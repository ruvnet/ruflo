// #5666: reindex must never leave the ADR index empty. It stores every current record first,
// then deletes only keys without an ADR file, and deletes nothing unless the new index is complete.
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

function fixture({ adrs, seed = {}, env = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'ruflo-adr-reindex-5666-'));
  const bin = join(root, 'bin');
  const project = join(root, 'project');
  mkdirSync(bin);
  mkdirSync(join(project, 'docs', 'adr'), { recursive: true });
  // Mark the project root, so a stray .swarm or .git above the temp dir cannot
  // make reindex treat an ancestor as the project (#5705).
  mkdirSync(join(project, '.git'));
  writeFileSync(join(bin, 'npx'), FAKE_CLI);
  chmodSync(join(bin, 'npx'), 0o755);
  for (const [name, body] of Object.entries(adrs)) writeFileSync(join(project, 'docs', 'adr', name), body);
  const db = join(root, 'db.json');
  writeFileSync(db, JSON.stringify(seed));
  const calls = join(root, 'calls.jsonl');
  writeFileSync(calls, '');
  const r = spawnSync(process.execPath, [reindex], {
    cwd: project,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH || ''}`,
      ADR_ROOT: project,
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
    rows: Object.keys(JSON.parse(readFileSync(db, 'utf8'))).map((k) => k.replace('\u0000', ' ')).sort(),
  };
  rmSync(root, { recursive: true, force: true });
  return out;
}

const adr = (n, extra = '') => `# ADR-${n}: Decision ${n}\n\nStatus: Accepted\n${extra}\n## Context\nText\n`;
const row = (ns, key) => ({ [`${ns}\u0000${key}`]: 'old' });

test('stores every record before deleting, and deletes only keys without a source', () => {
  const r = fixture({
    adrs: {
      'ADR-001-a.md': adr('001'),
      'ADR-002-b.md': adr('002', '\n**Supersedes**: ADR-001\n'),
    },
    seed: {
      ...row('adr-patterns', 'ADR-001::ADR-001-a'),
      ...row('adr-patterns', 'ADR-009::ADR-009-removed'),
      ...row('adr-edges', 'related:ADR-009__ADR-001'),
    },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.calls.filter((c) => c.cmd === 'purge').length, 0, 'no namespace purge');
  const lastStore = r.calls.map((c) => c.cmd).lastIndexOf('store');
  const firstDelete = r.calls.findIndex((c) => c.cmd === 'delete');
  assert.ok(firstDelete > lastStore, 'every store happens before the first delete');
  assert.deepEqual(r.calls.filter((c) => c.cmd === 'delete').map((c) => `${c.ns} ${c.key}`).sort(), [
    'adr-edges related:ADR-009__ADR-001',
    'adr-patterns ADR-009::ADR-009-removed',
  ]);
  assert.deepEqual(r.rows, [
    'adr-edges supersedes:ADR-001__ADR-002',
    'adr-patterns ADR-001::ADR-001-a',
    'adr-patterns ADR-002::ADR-002-b',
  ]);
  assert.equal(r.json.postCondition.ok, true);
});

test('a failed store keeps every old row and exits 1', () => {
  const r = fixture({
    adrs: { 'ADR-001-a.md': adr('001'), 'ADR-002-b.md': adr('002') },
    seed: { ...row('adr-patterns', 'ADR-009::ADR-009-removed') },
    env: { FAKE_FAIL_STORE: 'ADR-002::ADR-002-b' },
  });
  assert.equal(r.status, 1);
  assert.equal(r.calls.filter((c) => c.cmd === 'delete' || c.cmd === 'purge').length, 0);
  assert.ok(r.rows.includes('adr-patterns ADR-009::ADR-009-removed'));
  assert.ok(r.rows.includes('adr-patterns ADR-001::ADR-001-a'));
  assert.match(r.json.staleRemovalSkipped, /store failed/);
});

test('an unreadable namespace after the stores removes nothing and exits 1', () => {
  const r = fixture({
    adrs: { 'ADR-001-a.md': adr('001') },
    seed: { ...row('adr-patterns', 'ADR-009::ADR-009-removed') },
    env: { FAKE_FAIL_LIST: 'adr-edges' },
  });
  assert.equal(r.status, 1);
  assert.equal(r.calls.filter((c) => c.cmd === 'delete').length, 0);
  assert.ok(r.rows.includes('adr-patterns ADR-009::ADR-009-removed'));
  assert.match(r.json.staleRemovalSkipped, /could not be read/);
});

test('more than 20 ADRs pass the post-condition (the list default of 20 is not used)', () => {
  const adrs = {};
  for (let i = 1; i <= 25; i++) { const n = String(i).padStart(3, '0'); adrs[`ADR-${n}-d.md`] = adr(n); }
  const r = fixture({ adrs });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.json.postCondition.actual, 25);
  assert.equal(r.json.postCondition.ok, true);
});

test('dry run stores and removes nothing but reports the stale keys', () => {
  const r = fixture({
    adrs: { 'ADR-001-a.md': adr('001') },
    seed: { ...row('adr-patterns', 'ADR-009::ADR-009-removed') },
    env: { REINDEX_DRY_RUN: '1' },
  });
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls.filter((c) => c.cmd !== 'list'), []);
  assert.deepEqual(r.json.stale['adr-patterns'], ['ADR-009::ADR-009-removed']);
});
