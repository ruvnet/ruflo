#!/usr/bin/env node
/**
 * Regression guard: cost-tracker's `npx @claude-flow/cli…` fallback never runs
 * through a shell, and on win32 reaches npm's npx without one.
 *
 * The scripts pass caller and stored data as argv: outcome.mjs `-t <task>`,
 * track.mjs `--key session-<id> --value <JSON summary>` built from the session
 * transcript, _sessions.mjs `--key <key>` taken from `memory list`. Through
 * cmd.exe Node joins argv unquoted, so an argument with a space is split and an
 * unquoted `&` runs the rest of the line as a second command. spawnNpxSync()
 * therefore always spawns with shell:false: `node <npm>/bin/npx-cli.js` on
 * win32 (the npm next to the running node, else an absolute PATH directory
 * holding npx.cmd, never the working directory) and `npx` on POSIX.
 *
 * Hermetic: the real npx runs against an npm registry on 127.0.0.1 started by
 * this test (empty user/global npmrc, temp cache and prefix) that serves a fake
 * @claude-flow/cli logging its argv. RUFLO_PLUGIN_SKIP_LOCAL_CLI /
 * RUFLO_PLUGIN_SKIP_PATH_CLI keep an installed ruflo out; HOME is a temp dir.
 *
 * Usage (from repo root):
 *   node plugins/ruflo-cost-tracker/scripts/test-npx-noshell.mjs
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { encodeProjectPath } from './_encode-project-path.mjs';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));

let passed = 0, failed = 0;
function assert(cond, label, detail = '') {
  if (cond) { passed++; console.log(`ok: ${label}`); return; }
  failed++;
  console.error(`FAIL: ${label}${detail ? `\n     ${detail}` : ''}`);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const write = (file, body) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body); };

/** Minimal ustar + gzip, enough for npm to unpack a package tarball. */
function tarGz(files) {
  const blocks = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write('0000755\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/** `node <script> …args`, async: this process has to keep serving the registry meanwhile. */
function run(node, script, args, env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(node, [join(SCRIPTS, script), ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill(), 180_000);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: `${stderr}${e.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

// The fake @claude-flow/cli: logs its argv, answers `memory list` / `memory retrieve`.
const FAKE_CLI = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  'const argv = process.argv.slice(2);',
  "fs.appendFileSync(process.env.RUFLO_TEST_ARGV_LOG, JSON.stringify(argv) + '\\n');",
  "const sub = argv.slice(0, 2).join(' ');",
  "if (sub === 'memory list') console.log(process.env.RUFLO_TEST_MEMORY_LIST || '[]');",
  "else if (sub === 'memory retrieve') console.log(process.env.RUFLO_TEST_MEMORY_VALUE || 'null');",
  "else console.log('[OK] done');",
  '',
].join('\n');

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-cost-npx-noshell-')));
let server = null;
try {
  // ── resolveNpmBinLaunch(): where npx comes from, never via a shell ────────
  let resolveNpmBinLaunch = null;
  try {
    ({ resolveNpmBinLaunch } = await import(pathToFileURL(join(SCRIPTS, '_npx.mjs')).href));
  } catch (e) {
    assert(false, 'scripts/_npx.mjs loads', e.message);
  }
  assert(typeof resolveNpmBinLaunch === 'function', '_npx.mjs exports resolveNpmBinLaunch()');
  if (typeof resolveNpmBinLaunch === 'function') {
    const nodeDir = join(TMP, 'node dir');
    const bundled = join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    write(bundled, '');
    const execPath = join(nodeDir, 'node.exe');
    const npmPrefix = (dir) => {
      write(join(dir, 'npx.cmd'), '@ECHO off\r\n');
      write(join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js'), '');
      return join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    };
    const prefix = join(TMP, 'npm prefix');
    const onPath = npmPrefix(prefix);
    npmPrefix(join(TMP, 'rel prefix'));
    const bare = join(TMP, 'bare node', 'node.exe');
    let r = resolveNpmBinLaunch('npx', { PATH: prefix }, 'win32', execPath);
    assert(same(r, { command: execPath, args: [bundled] }), 'win32: the npm next to the running node comes first', JSON.stringify(r));
    r = resolveNpmBinLaunch('npx', { Path: prefix }, 'win32', bare);
    assert(same(r, { command: bare, args: [onPath] }), 'win32: else npx-cli.js of an absolute PATH dir holding npx.cmd (`Path` key)', JSON.stringify(r));
    // `rel prefix` is a real npm prefix, reachable only as a relative PATH entry.
    const cwdBefore = process.cwd();
    process.chdir(TMP);
    try {
      r = resolveNpmBinLaunch('npx', { PATH: `rel prefix;.;${prefix}` }, 'win32', bare);
      assert(same(r, { command: bare, args: [onPath] }), 'win32: relative PATH entries (the working directory) are never searched', JSON.stringify(r));
      r = resolveNpmBinLaunch('npx', { PATH: 'rel prefix;.' }, 'win32', bare);
      assert(r === null, 'win32: no npm next to node and none on an absolute PATH dir → null', JSON.stringify(r));
    } finally {
      process.chdir(cwdBefore);
    }
    r = resolveNpmBinLaunch('npx', { PATH: prefix }, 'linux', execPath);
    assert(same(r, { command: 'npx', args: [] }), 'POSIX: `npx` itself, as before', JSON.stringify(r));
  }

  // ── end to end: the real npx against a registry on 127.0.0.1 ──────────────
  const pkg = '@claude-flow/cli';
  const version = '0.0.0-npx-noshell-test';
  const tgz = tarGz({
    'package/package.json': JSON.stringify({ name: pkg, version, bin: { cli: 'bin/cli.js' } }),
    'package/bin/cli.js': FAKE_CLI,
  });
  const requests = [];
  server = createServer((req, res) => {
    requests.push(req.url);
    const url = decodeURIComponent(req.url);
    if (url === `/${pkg}`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        name: pkg,
        'dist-tags': { latest: version },
        versions: {
          [version]: {
            name: pkg, version, bin: { cli: 'bin/cli.js' },
            dist: {
              tarball: `http://127.0.0.1:${server.address().port}/tarballs/cli.tgz`,
              integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}`,
            },
          },
        },
      }));
    } else if (url === '/tarballs/cli.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(tgz);
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const HOME = join(TMP, 'home');
  const PROJECT = join(TMP, 'project dir');
  // npm's local prefix stops here, so no project .npmrc above the temp dir applies.
  write(join(PROJECT, 'package.json'), '{"private":true}\n');
  write(join(TMP, 'user.npmrc'), '');
  write(join(TMP, 'global.npmrc'), '');
  const ARGV_LOG = join(TMP, 'argv.jsonl');
  const CANARY = join(TMP, 'injected.txt');
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^npm_config_|_proxy$|^(CLI_CORE|NODE_OPTIONS|CLAUDE_FLOW_CWD|TRACK_\w+|CONV_\w+)$/i.test(k)) delete env[k];
  }
  Object.assign(env, {
    HOME, USERPROFILE: HOME,
    RUFLO_PLUGIN_SKIP_LOCAL_CLI: '1', RUFLO_PLUGIN_SKIP_PATH_CLI: '1',
    RUFLO_TEST_ARGV_LOG: ARGV_LOG,
    npm_config_registry: `http://127.0.0.1:${server.address().port}/`,
    npm_config_userconfig: join(TMP, 'user.npmrc'),
    npm_config_globalconfig: join(TMP, 'global.npmrc'),
    npm_config_cache: join(TMP, 'npm cache'),
    npm_config_prefix: join(TMP, 'npm global'),
    npm_config_update_notifier: 'false',
    npm_config_yes: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_noproxy: '127.0.0.1',
  });
  const calls = () => (existsSync(ARGV_LOG) ? readFileSync(ARGV_LOG, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const reset = () => rmSync(ARGV_LOG, { force: true });
  const injection = `echo INJECTED> "${CANARY}"`;

  // outcome.mjs: `-t <task>` comes from whoever runs the recommendation.
  const task = `fix "a b" & ${injection}`;
  const outcomeArgv = [['hooks', 'model-outcome', '-t', task, '-m', 'haiku', '-o', 'success']];
  reset();
  let out = await run(process.execPath, 'outcome.mjs', [task, 'haiku', 'success'], env, PROJECT);
  assert(out.code === 0, 'outcome.mjs exits 0 through the npx fallback', out.stderr.slice(-1500));
  assert(same(calls(), outcomeArgv), 'outcome.mjs: a task with spaces, quotes and `&` reaches the CLI as one argument', JSON.stringify(calls()));

  // track.mjs (the Stop hook): key and JSON value are built from the transcript.
  const sid = `s1 & ${injection}`;
  const transcriptCwd = 'C:\\work dir\\a&b "q" | <x> ^ y';
  write(join(HOME, '.claude', 'projects', encodeProjectPath(PROJECT), 'sess.jsonl'), [
    { sessionId: sid, cwd: transcriptCwd, timestamp: '2026-12-16T00:00:00.000Z', type: 'user' },
    { sessionId: sid, cwd: transcriptCwd, timestamp: '2026-12-16T00:00:05.000Z', type: 'assistant',
      message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 20 } }, requestId: 'r1' },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  reset();
  out = await run(process.execPath, 'track.mjs', [], { ...env, TRACK_CWD: PROJECT, TRACK_QUIET: '1' }, PROJECT);
  let c = calls();
  const head = ['memory', 'store', '--namespace', 'cost-tracking', '--key', `session-${sid}`, '--value'];
  let stored = null;
  try { stored = JSON.parse(c[0]?.[7]); } catch { /* asserted below */ }
  assert(out.code === 0 && c.length === 1 && c[0].length === 8 && same(c[0].slice(0, 7), head),
    'track.mjs: `memory store --key session-<id> --value <JSON>` arrives as 8 arguments', `${JSON.stringify(c)} ${out.stderr.slice(-1500)}`);
  assert(stored?.sessionId === sid && stored?.cwd === transcriptCwd && stored?.messageCount === 1,
    'track.mjs: the JSON value (spaces, quotes, `&`, `|`, `<>`, `^`) arrives byte-for-byte', JSON.stringify(stored));

  // conversation.mjs (_sessions.mjs): the retrieve key comes back from `memory list`.
  const storedKey = `session-k2 & ${injection}`;
  reset();
  out = await run(process.execPath, 'conversation.mjs', [], {
    ...env,
    CONV_FORMAT: 'json',
    RUFLO_TEST_MEMORY_LIST: JSON.stringify([{ key: storedKey }]),
    RUFLO_TEST_MEMORY_VALUE: JSON.stringify({ sessionId: 'k2', messageCount: 1, total_cost_usd: 0.5 }),
  }, PROJECT);
  c = calls();
  const retrieve = c.filter((a) => a[1] === 'retrieve');
  assert(out.code === 0 && same(retrieve, [['memory', 'retrieve', '--namespace', 'cost-tracking', '--key', storedKey, '--value-only']]),
    'conversation.mjs: a stored key with `&` and quotes is retrieved as one argument', `${JSON.stringify(c)} ${out.stderr.slice(-1500)}`);
  let conv = null;
  try { conv = JSON.parse(out.stdout); } catch { /* asserted below */ }
  assert(conv?.conversationCount === 1 && conv?.total_cost_usd === 0.5, 'conversation.mjs: the retrieved record is read back', out.stdout.slice(0, 500));

  // ── win32: node without npm next to it (npm reachable only through PATH) ──
  if (process.platform !== 'win32') {
    console.log('\n# win32 npm-on-PATH cases SKIPPED (POSIX runs `npx` from PATH)');
  } else if (!existsSync(join(dirname(process.execPath), 'npx.cmd'))) {
    console.log('\n# win32 npm-on-PATH cases SKIPPED (no npx.cmd next to this node)');
  } else {
    const bareDir = join(TMP, 'node without npm');
    const bareNode = join(bareDir, 'node.exe');
    mkdirSync(bareDir);
    try { linkSync(process.execPath, bareNode); } catch { copyFileSync(process.execPath, bareNode); }
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
    reset();
    out = await run(bareNode, 'outcome.mjs', [task, 'haiku', 'success'],
      { ...env, [pathKey]: `${dirname(process.execPath)};${env[pathKey] || ''}` }, PROJECT);
    assert(out.code === 0 && same(calls(), outcomeArgv),
      'win32, no npm next to node: npx-cli.js of the npm prefix on PATH runs, argv intact', `${JSON.stringify(calls())} ${out.stderr.slice(-1500)}`);
    // No npm anywhere: a clean failure, nothing run.
    reset();
    out = await run(bareNode, 'outcome.mjs', [task, 'haiku', 'success'],
      { ...env, [pathKey]: `${bareDir};${join(process.env.SystemRoot || 'C:\\Windows', 'System32')}` }, PROJECT);
    assert(out.code !== 0 && out.code !== null && calls().length === 0 && /emit failed/.test(out.stderr),
      'win32, no npm at all: outcome.mjs reports the failure and runs nothing', `code ${out.code}: ${out.stderr.slice(-800)}`);
  }

  assert(!existsSync(CANARY), 'no argument was ever run as a shell command');
  const strays = requests.filter((u) => !/^\/(@claude-flow\/cli|tarballs\/cli\.tgz)$/.test(decodeURIComponent(u)));
  assert(requests.length > 0 && strays.length === 0, 'npm fetched only the fake package from 127.0.0.1', JSON.stringify(strays));
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed === 0 ? 0 : 1);
