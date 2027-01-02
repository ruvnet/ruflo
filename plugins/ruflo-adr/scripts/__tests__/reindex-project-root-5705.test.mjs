// #5705: reindex run below the project root (or with no ADR file) must not treat
// every ADR it did not scan as deleted. It refuses, changes nothing and exits 1.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const reindex = resolve(dirname(fileURLToPath(import.meta.url)), '../reindex.mjs');

// A stateful stand-in for `npx @claude-flow/cli@latest memory ...`: rows live in a JSON file,
// store upserts, delete removes, list honours --limit like the real CLI (default 20).
const FAKE_CLI = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const flag = (n) => args.find((a) => a.startsWith('--' + n + '='))?.slice(n.length + 3);
const cmd = args[2];
const ns = flag('namespace'); const key = flag('key');
appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ cmd, ns, key }) + '\\n');
const db = process.env.FAKE_DB;
const rows = existsSync(db) ? JSON.parse(readFileSync(db, 'utf8')) : {};
const save = () => writeFileSync(db, JSON.stringify(rows));
if (cmd === 'store') {
  if (process.env.FAKE_FAIL_STORE && key === process.env.FAKE_FAIL_STORE) { console.error('store refused'); process.exit(3); }
  rows[ns + '\\u0000' + key] = flag('value'); save(); process.exit(0);
}
if (cmd === 'delete') { delete rows[ns + '\\u0000' + key]; save(); process.exit(0); }
if (cmd === 'purge') { for (const k of Object.keys(rows)) if (k.startsWith(ns + '\\u0000')) delete rows[k]; save(); process.exit(0); }
if (cmd === 'list') {
  if (process.env.FAKE_FAIL_LIST === ns) { console.error('database busy'); process.exit(4); }
  const limit = Number(flag('limit') || 20);
  const out = Object.keys(rows).filter((k) => k.startsWith(ns + '\\u0000'))
    .map((k) => ({ key: k.split('\\u0000')[1], namespace: ns }));
  console.log(JSON.stringify(out.slice(0, limit))); process.exit(0);
}
console.error('unexpected ' + cmd); process.exit(9);
`;

const adr = (n) => `# ADR-${n}: Decision ${n}\n\nStatus: Accepted\n\n## Context\nText\n`;

// project/.git marks the root; ADRs in project/docs/adr and project/packages/web/docs/adr.
function run({ cwdRel, env = {}, withAdrs = true }) {
  const root = mkdtempSync(join(tmpdir(), 'ruflo-adr-reindex-5705-'));
  const bin = join(root, 'bin');
  const project = join(root, 'project');
  mkdirSync(bin);
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(project, 'docs', 'adr'), { recursive: true });
  mkdirSync(join(project, 'packages', 'web', 'docs', 'adr'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  if (withAdrs) {
    for (const n of ['001', '002']) writeFileSync(join(project, 'docs', 'adr', `ADR-${n}-decision.md`), adr(n));
    writeFileSync(join(project, 'packages', 'web', 'docs', 'adr', 'ADR-003-decision.md'), adr('003'));
  }
  writeFileSync(join(bin, 'npx'), FAKE_CLI);
  chmodSync(join(bin, 'npx'), 0o755);
  const seed = {};
  for (const k of ['ADR-001::ADR-001-decision', 'ADR-002::ADR-002-decision', 'ADR-003::ADR-003-decision']) seed[`adr-patterns\u0000${k}`] = 'old';
  const db = join(root, 'db.json');
  writeFileSync(db, JSON.stringify(seed));
  const calls = join(root, 'calls.jsonl');
  writeFileSync(calls, '');
  const env0 = { ...process.env };
  delete env0.ADR_ROOT; delete env0.ADR_DB_ROOT; delete env0.REINDEX_ALLOW_EMPTY;
  const r = spawnSync(process.execPath, [reindex], {
    cwd: join(project, cwdRel),
    env: {
      ...env0,
      PATH: `${bin}:${process.env.PATH || ''}`,
      REINDEX_FORMAT: 'json',
      FAKE_DB: db,
      FAKE_CALLS: calls,
      RUFLO_PLUGIN_SKIP_LOCAL_CLI: '1',
      RUFLO_PLUGIN_SKIP_PATH_CLI: '1',
      ...env,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const out = {
    status: r.status,
    json: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })(),
    stdout: r.stdout, stderr: r.stderr,
    calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    rows: Object.keys(JSON.parse(readFileSync(db, 'utf8'))).length,
  };
  rmSync(root, { recursive: true, force: true });
  return out;
}

const writes = (r) => r.calls.filter((c) => c.cmd !== 'list');

test('in a subfolder with its own ADR: refuses, removes nothing, exits 1', () => {
  const r = run({ cwdRel: join('packages', 'web') });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(writes(r), [], 'no store or delete');
  assert.equal(r.rows, 3);
  assert.match(r.json.refused, /inside the project/);
});

test('in a subfolder with no ADR: refuses, removes nothing, exits 1', () => {
  const r = run({ cwdRel: 'src' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(writes(r), []);
  assert.equal(r.rows, 3);
});

test('a dry run in a subfolder is refused too', () => {
  const r = run({ cwdRel: 'src', env: { REINDEX_DRY_RUN: '1' } });
  assert.equal(r.status, 1);
  assert.match(r.json.refused, /inside the project/);
});

test('at the project root with no ADR file: refuses unless REINDEX_ALLOW_EMPTY=1', () => {
  const refused = run({ cwdRel: '.', withAdrs: false });
  assert.equal(refused.status, 1);
  assert.deepEqual(writes(refused), []);
  assert.equal(refused.rows, 3);
  assert.match(refused.json.refused, /no ADR files/);
  const allowed = run({ cwdRel: '.', withAdrs: false, env: { REINDEX_ALLOW_EMPTY: '1' } });
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.equal(allowed.rows, 0);
});

test('at the project root: reconciles every ADR, including those in subfolders', () => {
  const r = run({ cwdRel: '.' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.refused, null);
  assert.equal(r.json.total, 3);
  assert.equal(r.rows, 3);
  assert.equal(r.calls.filter((c) => c.cmd === 'delete').length, 0);
});
