#!/usr/bin/env node
/**
 * Regression guard: the cost of a session includes its sub-agents. Claude Code writes their
 * transcripts to <session>/subagents/, and track.mjs / session.mjs read only the main one, so the
 * stored record and the budget missed them. ledger.mjs reads every file, so all three must agree.
 *
 * Hermetic: fake HOME, TRACK_DRY_RUN=1, a stub npx as the memory store, no network.
 * The budget case is skipped on Windows, where the stub npx cannot run.
 *
 * Usage: node plugins/ruflo-cost-tracker/scripts/test-subagent-spend.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeProjectPath } from './_encode-project-path.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
let failed = 0;
const test = (name, fn) => { try { fn(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}\n     ${error.message}`); } };

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cost-subagents-')));
const home = join(TMP, 'home');
const project = join(TMP, 'project');
const bin = join(TMP, 'bin');
const logs = join(home, '.claude', 'projects', encodeProjectPath(project));
for (const dir of [project, bin, join(logs, 's1', 'subagents', 'nested'), join(logs, 's2', 'subagents')]) mkdirSync(dir, { recursive: true });

// Opus 5.5 output only: 100,000 tokens = $2.
const line = (id, usd, sessionId, isSidechain) => `${JSON.stringify({
  type: 'assistant', sessionId, cwd: project, isSidechain, requestId: `r-${id}`, timestamp: '2026-12-31T00:00:00.000Z',
  message: { id, role: 'assistant', model: 'claude-opus-5-5', usage: { input_tokens: 0, output_tokens: usd * 50_000 } },
})}\n`;
const main = join(logs, 's1.jsonl');
writeFileSync(main, line('lead', 10, 's1', false));
writeFileSync(join(logs, 's1', 'subagents', 'agent-a.jsonl'), line('a', 8, 's1', true) + line('a', 8, 's1', true));
// A copy of the parent's message, as in a sub-agent that starts from its context, counts once.
writeFileSync(join(logs, 's1', 'subagents', 'agent-b.jsonl'), line('lead', 10, 's1', true) + line('b', 8, 's1', true));
writeFileSync(join(logs, 's1', 'subagents', 'nested', 'agent-c.jsonl'), line('c', 8, 's1', true));
writeFileSync(join(logs, 's1', 'subagents', 'agent-a.meta.json'), '{}');
// Another session, with a sub-agent of its own.
writeFileSync(join(logs, 's2.jsonl'), line('other', 1, 's2', false));
writeFileSync(join(logs, 's2', 'subagents', 'agent-d.jsonl'), line('d', 2, 's2', true));

const store = join(TMP, 'store.json');
writeFileSync(join(bin, 'npx'), `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2), at = (n) => args[args.indexOf(n) + 1];
const rows = JSON.parse(fs.readFileSync(${JSON.stringify(store)}, 'utf-8'));
if (args.includes('list')) console.log(JSON.stringify(rows.map((r) => ({ key: r.key }))));
else if (args.includes('export')) fs.writeFileSync(at('--output'), JSON.stringify({ count: rows.length, entries: rows }));
else if (args.includes('retrieve')) console.log((rows.find((r) => r.key === at('--key')) || {}).value || '');
else process.exitCode = 1;
`, { mode: 0o755 });

const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}${delimiter}${process.env.PATH}`, RUFLO_PLUGIN_SKIP_LOCAL_CLI: '1', RUFLO_PLUGIN_SKIP_PATH_CLI: '1' };
for (const k of ['TRACK_SESSION', 'TRACK_CWD', 'COST_PRICES', 'SESSION_QUIET', 'NODE_OPTIONS', 'CLAUDE_CONFIG_DIR', 'CLI_CORE']) delete env[k];
const run = (script, args = [], extra = {}) => spawnSync(process.execPath, [join(HERE, script), ...args], { cwd: project, encoding: 'utf-8', timeout: 30_000, env: { ...env, ...extra } });
const track = (file) => {
  const out = join(TMP, 'track.json');
  const r = run('track.mjs', [], { TRACK_CWD: project, TRACK_SESSION: file, TRACK_DRY_RUN: '1', TRACK_QUIET: '1', TRACK_OUT: out });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(readFileSync(out, 'utf-8'));
};
const usd = (value) => Math.round(value * 100) / 100;

test('track.mjs: $10 lead and three $8 sub-agents are $34 in 4 responses', () => {
  const rec = track(main);
  assert.equal(usd(rec.total_cost_usd), 34);
  assert.equal(rec.messageCount, 4);
  assert.equal(rec.sessionId, 's1');
});

test('track.mjs: only the sub-agents of the same session count', () => assert.equal(usd(track(join(logs, 's2.jsonl')).total_cost_usd), 3));

test('session.mjs: same total for the session', () => {
  const r = run('session.mjs', ['--session-id', 's1', '--format', 'json']);
  assert.equal(r.status, 0, r.stderr);
  const rec = JSON.parse(r.stdout);
  assert.equal(usd(rec.total_cost_usd), 34);
  assert.equal(rec.messageCount, 4);
});

test('ledger.mjs: the tracked sessions add up to the ledger', () => {
  const r = run('ledger.mjs', ['--provider', 'claude', '--since', 'all', '--format', 'json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(usd(JSON.parse(r.stdout).totals.usd), 37);
});

if (process.platform !== 'win32') {
  test('budget.mjs: a $20 budget is a HARD_STOP once the sub-agents spent it', () => {
    writeFileSync(store, JSON.stringify([
      { key: 'budget-config-1700000000001', value: JSON.stringify({ budget_usd: 20 }) },
      { key: 'session-s1', value: JSON.stringify(track(main)) },
    ]));
    const r = run('budget.mjs', ['check']);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /HARD_STOP/);
  });
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
