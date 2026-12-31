#!/usr/bin/env node
// `memory list` returns the newest 20 rows unless given --limit (cli-core: 100).
// The cost scripts must read the whole namespace: a total that stops at 20
// sessions is too low, and a budget row older than the newest 20 is not found.
//
// A fake `npx` on PATH serves rows from a JSON file with those defaults, newest
// first. Expected values are worked out by hand from the fixture.

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
let failed = 0;
function check(cond, label) {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`);
  if (!cond) failed++;
}

if (process.platform === 'win32') {
  console.log('skip: fake npx shim is POSIX-only');
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'cost-list-'));
const store = join(dir, 'store.json');
writeFileSync(join(dir, 'npx'), `#!${process.execPath}
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const rows = JSON.parse(require('fs').readFileSync(${JSON.stringify(store)}, 'utf8'))
  .filter((r) => r.namespace === flag('--namespace'));
if (args.includes('list')) {
  const byDefault = args.some((a) => a.includes('cli-core')) ? 100 : 20;
  const limit = Number(flag('--limit') ?? byDefault);
  const out = JSON.stringify(rows.reverse().slice(0, limit).map(({ value, ...row }) => row), null, 2);
  process.stdout.write(process.env.CUT ? out.slice(0, out.lastIndexOf('}') - 5) + ']' : out);
} else if (args.includes('export') && process.env.EXPORT) {
  const entries = rows.reverse().map((r) => ({ key: r.key, namespace: r.namespace, value: JSON.stringify(r.value) }));
  require('fs').writeFileSync(flag('--output'), JSON.stringify({ schema: 'ruflo-memory-export/v1.1', count: entries.length, entries }));
} else if (args.includes('retrieve')) {
  if (process.env.CALLS) require('fs').appendFileSync(process.env.CALLS, flag('--key') + '\\n');
  const row = rows.find((r) => r.key === flag('--key'));
  if (row) process.stdout.write(JSON.stringify(row.value)); else process.exitCode = 1;
} else process.exitCode = 1;
`);
chmodSync(join(dir, 'npx'), 0o755);

const now = Date.now();
const row = (namespace, key, value) => ({
  id: `entry_${key}`, key, namespace, size: 400, accessCount: 0, hasEmbedding: true,
  createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), value,
});
const budget = (stamp, usd) => row('cost-tracking', `budget-config-${stamp}`, { budget_usd: usd, setAt: 'x' });
// `n` sessions of `usd` each, a minute apart, all within the last day.
const sessions = (n, usd) => Array.from({ length: n }, (_, i) => row('cost-tracking', `session-s${i}`, {
  sessionId: `s${i}`, capturedAt: new Date(now - (n - i) * 60_000).toISOString(),
  total_cost_usd: usd, messageCount: 1, byModel: {}, byTier: { opus: usd },
}));

/** Run a script against `rows`, given oldest first. */
function run(rows, script, args = [], env = {}) {
  writeFileSync(store, JSON.stringify(rows));
  const r = spawnSync(process.execPath, [join(SCRIPTS, script), ...args], {
    cwd: dir, encoding: 'utf8',
    env: {
      ...process.env, CLI_CORE: '', ...env,
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      RUFLO_PLUGIN_SKIP_LOCAL_CLI: '1', RUFLO_PLUGIN_SKIP_PATH_CLI: '1',
    },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { status: r.status, json, stderr: r.stderr };
}
const budgetCheck = (rows, env) => run(rows, 'budget.mjs', ['check'], { BUDGET_QUIET: '1', ...env });

console.log('a $100 budget, then 25 sessions of $5 ($125)');
const spent125 = [budget(1700000000000, 500), budget(1700000000001, 100), ...sessions(25, 5)];
{
  const { status, json } = budgetCheck(spent125);
  check(json?.budget_usd === 100, `finds the latest budget behind 25 newer rows (got ${json?.budget_usd ?? json?.error})`);
  check(json?.spent_usd === 125 && json?.sessionCount === 25, `spent $125 in 25 sessions (got $${json?.spent_usd ?? json?.totalSpend}, ${json?.sessionCount ?? json?.recordCount})`);
  check(json?.level === 'HARD_STOP' && status === 1, `HARD_STOP, exit 1 (got ${json?.level}, exit ${status})`);
}

console.log('the same spend with the budget set last');
{
  const { status, json } = budgetCheck([...sessions(25, 5), budget(1700000000001, 100)]);
  check(json?.utilization_pct === 125, `125% used (got ${json?.utilization_pct}%)`);
  check(json?.level === 'HARD_STOP' && status === 1, `HARD_STOP, exit 1 (got ${json?.level}, exit ${status})`);
}

console.log('the other reports over the same 25 sessions');
{
  const summary = run(spent125, 'summary.mjs', ['--format', 'json']).json;
  check(summary?.total_cost_usd === 125 && summary?.budget?.level === 'HARD_STOP',
    `summary: $125, HARD_STOP (got $${summary?.total_cost_usd}, ${summary?.budget?.level})`);
  const conversation = run(spent125, 'conversation.mjs', [], { CONV_FORMAT: 'json' }).json;
  check(conversation?.conversationCount === 25, `conversation: 25 (got ${conversation?.conversationCount})`);
  const projection = run(spent125, 'projection.mjs', ['--window', '1d', '--format', 'json']).json;
  check(projection?.measurement?.usdPerDay === 125, `projection: $125 a day (got $${projection?.measurement?.usdPerDay})`);
}

console.log('25 federation events of $0.25 from one peer today ($6.25, over the $5 threshold)');
{
  const events = Array.from({ length: 25 }, (_, i) => row('federation-spend', `fed-spend-${i}`, {
    peerId: 'p1', usdSpent: 0.25, tokensUsed: 10, ts: new Date(now - 7_200_000).toISOString(),
  }));
  const { json } = run(events, 'federation.mjs', [], { FED_FORMAT: 'json' });
  check(json?.totalUsd24h === 6.25, `24h spend $6.25 (got $${json?.totalUsd24h})`);
}

console.log('CLI_CORE=1, whose own default is 100 rows: 120 sessions of $1');
{
  const { json } = budgetCheck([budget(1700000000001, 1000), ...sessions(120, 1)], { CLI_CORE: '1' });
  check(json?.spent_usd === 120, `spent $120 (got $${json?.spent_usd ?? json?.totalSpend})`);
}

console.log('a list of more than 1 MB (6000 rows)');
{
  const other = Array.from({ length: 6000 }, (_, i) => row('cost-tracking', `note-${i}`, {}));
  const { status, json, stderr } = budgetCheck([budget(1700000000001, 10), ...sessions(1, 5), ...other]);
  check(status === 0 && json?.spent_usd === 5, `read in full (exit ${status}, got $${json?.spent_usd}) ${stderr.trim()}`);
}

console.log('one memory export instead of a retrieve per session');
{
  const calls = join(dir, 'calls.log');
  writeFileSync(calls, '');
  const viaExport = budgetCheck(spent125, { EXPORT: '1', CALLS: calls });
  check(viaExport.json?.spent_usd === 125 && viaExport.json?.sessionCount === 25 && viaExport.status === 1,
    `export: $125 in 25 sessions, exit 1 (got $${viaExport.json?.spent_usd}, exit ${viaExport.status}) ${viaExport.stderr.trim()}`);
  const { readFileSync } = await import('node:fs');
  const sessionReads = () => readFileSync(calls, 'utf8').split('\n').filter((k) => k.startsWith('session-')).length;
  check(sessionReads() === 0, `no per-session retrieve calls (got ${sessionReads()})`);
  writeFileSync(calls, '');
  const fallback = budgetCheck(spent125, { CALLS: calls });
  check(fallback.json?.spent_usd === 125 && sessionReads() === 25,
    `without export: falls back to 25 retrieves, same $125 (got $${fallback.json?.spent_usd}, ${sessionReads()})`);
}

console.log('a list whose JSON is cut off');
{
  const { status, stderr } = budgetCheck(spent125, { CUT: '1' });
  check(status === 2 && /unreadable JSON/.test(stderr), `is an error, exit 2 (got exit ${status})`);
}

console.log('unchanged: up to 20 rows, and no budget');
{
  const small = budgetCheck([budget(1700000000001, 100), ...sessions(3, 5)]);
  check(small.status === 0 && small.json?.spent_usd === 15 && small.json?.level === 'OK', '3 sessions of $5: $15, OK, exit 0');
  const none = budgetCheck(sessions(3, 5));
  check(none.status === 0 && none.json?.error === 'no budget configured', 'no budget row: "no budget configured", exit 0');
  const empty = budgetCheck([]);
  check(empty.status === 0 && empty.json?.totalSpend === 0, 'empty namespace: $0, exit 0');
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
