#!/usr/bin/env node
/**
 * Regression guard: health.mjs runs its four subchecks (budget, burn, anomaly,
 * projection) with the node that is running it, not with whatever `node` a
 * PATH lookup finds.
 *
 * `spawn('node', …)` searched PATH. With no node on PATH (health.mjs started
 * by absolute path) every subcheck failed with `spawn node ENOENT` (exit 127)
 * and the gate reported UNHEALTHY. Another `node` earlier on PATH ran instead,
 * and on POSIX so did a `node` file in the project directory reached through
 * a relative PATH entry (`.` or an empty one).
 *
 * Hermetic: PATH holds a fake `ruflo` that answers `memory list` with [];
 * RUFLO_PLUGIN_SKIP_LOCAL_CLI keeps a built CLI checkout out; HOME is a temp
 * dir. No network.
 *
 * Usage (from repo root):
 *   node plugins/ruflo-cost-tracker/scripts/test-health-node-execpath.mjs
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';

let passed = 0, failed = 0;
function assert(cond, label, detail = '') {
  if (cond) { passed++; console.log(`ok: ${label}`); return; }
  failed++;
  console.error(`FAIL: ${label}${detail ? `\n     ${detail}` : ''}`);
}
const write = (file, body, mode) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  if (mode) chmodSync(file, mode);
};

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-cost-health-node-')));
try {
  // A fake ruflo CLI, the only thing on PATH. win32: an npm shim the plugin
  // maps to `<running node> <bin>`. POSIX: a sh script (no node needed).
  const BIN = join(TMP, 'bin');
  if (WIN) {
    write(join(BIN, 'ruflo.cmd'), '@ECHO off\r\n');
    write(join(BIN, 'node_modules', 'ruflo', 'package.json'), JSON.stringify({ name: 'ruflo', bin: { ruflo: 'bin/ruflo.js' } }));
    write(join(BIN, 'node_modules', 'ruflo', 'bin', 'ruflo.js'),
      "console.log(process.argv.slice(2).join(' ').includes('memory list') ? '[]' : '[OK] done');\n");
  } else {
    write(join(BIN, 'ruflo'), `#!/bin/sh\ncase "$*" in *"memory list"*) echo '[]' ;; *) echo '[OK] done' ;; esac\n`, 0o755);
  }
  const PROJECT = join(TMP, 'project');
  mkdirSync(PROJECT);
  const CANARY = join(TMP, 'other-node-ran.txt');

  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const baseEnv = { ...process.env, HOME: join(TMP, 'home'), USERPROFILE: join(TMP, 'home'), RUFLO_PLUGIN_SKIP_LOCAL_CLI: '1', RUFLO_DAEMON_AUTOSTART: '0' };
  for (const k of Object.keys(baseEnv)) {
    if (/^(CLI_CORE|NODE_OPTIONS|RUFLO_PLUGIN_SKIP_PATH_CLI|HEALTH_\w+|BUDGET_\w+|BURN_\w+|ANOMALY_\w+|PROJECTION_\w+)$/i.test(k)) delete baseEnv[k];
  }

  /** health.mjs --format json, started with this node by absolute path. */
  const health = (path, label) => {
    const r = spawnSync(process.execPath, [join(SCRIPTS, 'health.mjs'), '--format', 'json'], {
      cwd: PROJECT, env: { ...baseEnv, [pathKey]: path }, encoding: 'utf-8', timeout: 120_000,
    });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* asserted below */ }
    const checks = json?.checks || [];
    const detail = `exit ${r.status}: ${JSON.stringify(checks.map((c) => `${c.name}=${c.exitCode} ${c.summary}`))} ${String(r.stderr).slice(-500)}`;
    assert(r.status === 0 && json?.overall?.ok === true, `${label}: health exits 0 (HEALTHY)`, detail);
    assert(checks.length === 4 && checks.every((c) => c.ok && !/\*\*error\*\*|ENOENT/.test(c.summary)),
      `${label}: all four subchecks ran and reported their result`, detail);
  };

  // 1 — no node on PATH at all: the subchecks still run.
  health(BIN, 'no node on PATH');

  // 2 — another `node` first on PATH is not used. win32: a copy of findstr.exe
  // named node.exe (any program would do); POSIX: a script that leaves a canary.
  const OTHER = join(TMP, 'other node');
  if (WIN) {
    mkdirSync(OTHER);
    copyFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'findstr.exe'), join(OTHER, 'node.exe'));
  } else {
    write(join(OTHER, 'node'), `#!/bin/sh\necho "$*" >> "${CANARY}"\n`, 0o755);
  }
  health(`${OTHER}${delimiter}${BIN}`, 'another node first on PATH');
  if (!WIN) assert(!existsSync(CANARY), 'another node first on PATH: it never ran', existsSync(CANARY) ? readFileSync(CANARY, 'utf-8') : '');

  // 3 — POSIX: a `node` file in the project is never reached through a
  // relative PATH entry (`.` and the empty entry both mean the cwd).
  if (WIN) {
    console.log('\n# relative-PATH case SKIPPED on win32 (the planted node would be a .exe)');
  } else {
    write(join(PROJECT, 'node'), `#!/bin/sh\necho "$*" >> "${CANARY}"\n`, 0o755);
    health(`.${delimiter}${delimiter}${BIN}`, 'a node in the project, relative PATH entries');
    assert(!existsSync(CANARY), 'the project\'s node never ran', existsSync(CANARY) ? readFileSync(CANARY, 'utf-8') : '');
  }
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed === 0 ? 0 : 1);
