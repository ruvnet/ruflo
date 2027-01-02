#!/usr/bin/env node
/**
 * Regression guard for ruvnet/ruflo#5169: every Claude version resolves to its
 * own price-book row at the list rates on
 * https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-31),
 * Haiku 5.5 switches rates above 100K prompt tokens, and track.mjs / session.mjs
 * price each response at its model's row with 1h cache writes at the 1h rate.
 *
 * Rates are literals here, not read from data/prices.json, so a wrong row fails.
 * Hermetic: fake HOME, TRACK_DRY_RUN=1, no network, no CLI.
 *
 * Usage: node plugins/ruflo-cost-tracker/scripts/test-price-book-5169.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeProjectPath } from './_encode-project-path.mjs';

delete process.env.COST_PRICES;
const { lookup, priceUsage, downshift } = await import('./_pricebook.mjs');
const { costForModel, PRICING } = await import('./_prices.mjs');
const { mergeCall } = await import('./_claude-calls.mjs');
const { advise } = await import('./advise.mjs');

const HERE = dirname(fileURLToPath(import.meta.url));
let failed = 0;
const test = (name, fn) => { try { fn(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}\n     ${error.message}`); } };
const close = (a, b, label = '') => assert.ok(Math.abs(a - b) < 1e-9, `${label} ${a} vs ${b}`);

// [input, 5m write, 1h write, cache read, output] USD per MTok, from the pricing page.
const PAGE = {
  'claude-fable-5-2': [8, 10, 16, 0.2, 40],
  'claude-fable-5-1': [10, 12.5, 20, 0.25, 50],
  'claude-fable-5': [10, 12.5, 20, 1, 50],
  'claude-opus-5-6': [4, 5, 8, 0.2, 20],
  'claude-opus-5-5': [4, 5, 8, 0.2, 20],
  'claude-opus-5': [5, 6.25, 10, 0.5, 25],
  'claude-opus-4-8': [5, 6.25, 10, 0.5, 25],
  'claude-opus-4-7': [5, 6.25, 10, 0.5, 25],
  'claude-opus-4-6': [5, 6.25, 10, 0.5, 25],
  'claude-opus-4-5': [5, 6.25, 10, 0.5, 25],
  'claude-opus-4-1': [15, 18.75, 30, 1.5, 75],
  'claude-opus-4': [15, 18.75, 30, 1.5, 75],
  'claude-sonnet-5-6': [2, 2.5, 4, 0.1, 10],
  'claude-sonnet-5-5': [2, 2.5, 4, 0.1, 10],
  'claude-sonnet-5': [2, 2.5, 4, 0.2, 10],
  'claude-sonnet-4-6': [3, 3.75, 6, 0.3, 15],
  'claude-sonnet-4-5': [3, 3.75, 6, 0.3, 15],
  'claude-sonnet-4': [3, 3.75, 6, 0.3, 15],
  'claude-haiku-5-5': [0.1, 0.125, 0.2, 0.01, 0.5],
  'claude-haiku-4-5': [1, 1.25, 2, 0.1, 5],
};

// Model id as logged → the row it must resolve to.
const IDS = {
  'claude-fable-5-2': 'claude-fable-5-2',
  'claude-fable-5-2-20261101': 'claude-fable-5-2',
  'claude-fable-5-2[1m]': 'claude-fable-5-2',
  'claude-fable-5-1': 'claude-fable-5-1',
  'claude-fable-5': 'claude-fable-5',
  'claude-fable-5-20260301': 'claude-fable-5', // a dated Fable 5 id must not be caught by fable-5-2
  'claude-opus-5-6': 'claude-opus-5-6',
  'claude-opus-5-6[1m]': 'claude-opus-5-6',
  'claude-opus-5-5': 'claude-opus-5-5',
  'claude-opus-5-5[1m]': 'claude-opus-5-5',
  'claude-opus-5': 'claude-opus-5',
  'claude-opus-5-20260520': 'claude-opus-5',
  'claude-opus-4-8': 'claude-opus-4-8',
  'claude-opus-4-7': 'claude-opus-4-7',
  'claude-opus-4-6': 'claude-opus-4-6',
  'claude-opus-4-5-20251101': 'claude-opus-4-5',
  'claude-opus-4-1-20250805': 'claude-opus-4-1',
  'claude-opus-4-20250514': 'claude-opus-4',
  'claude-opus-4-0': 'claude-opus-4',
  'claude-sonnet-5-6': 'claude-sonnet-5-6',
  'claude-sonnet-5-5': 'claude-sonnet-5-5',
  'claude-sonnet-5': 'claude-sonnet-5',
  'claude-sonnet-4-6': 'claude-sonnet-4-6',
  'claude-sonnet-4-5-20250929': 'claude-sonnet-4-5',
  'claude-sonnet-4-20250514': 'claude-sonnet-4',
  'claude-haiku-5-5': 'claude-haiku-5-5',
  'claude-haiku-4-5-20251001': 'claude-haiku-4-5',
  'claude-3-opus-20240229': 'claude-opus-legacy',
  'claude-3-7-sonnet-20250219': 'claude-sonnet-legacy',
  // Dotted ids (OpenRouter style, typed --compare ids) resolve to the same rows.
  'anthropic/claude-haiku-4.5': 'claude-haiku-4-5',
  'anthropic/claude-opus-4.8': 'claude-opus-4-8',
  'anthropic/claude-sonnet-4': 'claude-sonnet-4',
  'claude-opus-4.1': 'claude-opus-4-1',
  'claude-opus-5.6': 'claude-opus-5-6',
  'claude-sonnet-5.6': 'claude-sonnet-5-6',
  'claude-opus-5.5': 'claude-opus-5-5',
  'claude-sonnet-5.5': 'claude-sonnet-5-5',
  'claude-fable-5.2': 'claude-fable-5-2',
  'claude-haiku-5.5': 'claude-haiku-5-5',
};

for (const [model, want] of Object.entries(IDS)) {
  test(`lookup: ${model} → ${want}`, () => assert.equal(lookup(model, 'claude')?.id, want));
}

for (const [id, [input, w5, w1, read, output]] of Object.entries(PAGE)) {
  test(`rates: ${id} matches the pricing page`, () => {
    const e = lookup(id, 'claude');
    assert.equal(e.id, id);
    assert.deepEqual([e.input, e.cache_write_5m, e.cache_write_1h, e.cache_read, e.output], [input, w5, w1, read, output]);
    assert.notEqual(e.approx, true, 'a listed version is an exact row, not a family fallback');
  });
}

test('ledger: the issue example on claude-opus-4-8 costs $2.125, not $6.375', () => {
  const p = priceUsage('claude-opus-4-8', { input: 100_000, output: 20_000, cache_write_5m: 100_000, cache_write_1h: 0, cache_read: 1_000_000 }, 'claude');
  close(p.cost, 2.125);
});

test('ledger: an unlisted Fable minor falls back to the approx family row', () => {
  const e = lookup('claude-fable-5-3', 'claude');
  assert.equal(e.id, 'claude-fable-family');
  assert.equal(e.approx, true);
});

test('ledger: an unlisted newer Opus or Sonnet is priced near the current list, not at the pre-5 rates', () => {
  for (const [model, current] of [['claude-opus-5-9', 'claude-opus-5-6'], ['claude-opus-6', 'claude-opus-5-6'], ['claude-sonnet-5-9', 'claude-sonnet-5-6'], ['claude-sonnet-6', 'claude-sonnet-5-6']]) {
    const e = lookup(model, 'claude');
    assert.equal(e.approx, true, model);
    const now = lookup(current, 'claude');
    for (const rate of ['input', 'output', 'cache_write_5m', 'cache_write_1h', 'cache_read']) assert.equal(e[rate], now[rate], `${model} ${rate}`);
  }
});

// Haiku 5.5: prompt = input + cache reads + cache writes; over 100,000 → long-prompt rates for every token.
const haiku = (input) => ({ input, cache_read: 60_000, cache_write_5m: 20_000, cache_write_1h: 10_000, output: 1_000 });
test('haiku 5.5: a 100,000-token prompt (cache included) pays the base rates', () => {
  const p = priceUsage('claude-haiku-5-5', haiku(10_000), 'claude');
  close(p.cost, (10_000 * 0.1 + 60_000 * 0.01 + 20_000 * 0.125 + 10_000 * 0.2 + 1_000 * 0.5) / 1e6);
});
test('haiku 5.5: a 100,001-token prompt pays the long-prompt rates on all tokens', () => {
  const p = priceUsage('claude-haiku-5-5', haiku(10_001), 'claude');
  close(p.cost, (10_001 * 0.5 + 60_000 * 0.05 + 20_000 * 0.625 + 10_000 * 1 + 1_000 * 2.5) / 1e6);
  assert.ok(p.notes.some((n) => n.includes('long-prompt')), p.notes.join('; '));
});

test('advise: every listed Opus, Sonnet and Fable version has a downshift target that is priced', () => {
  for (const id of Object.keys(PAGE)) {
    if (/haiku|opus-4-1|opus-4$|sonnet-4$/.test(id)) continue;
    const to = downshift(id, 'claude');
    assert.ok(to && lookup(to, 'claude')?.id === to, `${id} → ${to}`);
  }
});

test('advise: Opus 5 sub-agents are compared with Sonnet 5.5, whose cache reads cost less than Sonnet 5', () => {
  // Saves $0.99 against Sonnet 5 (under the $1 cutoff) and $1.22 against Sonnet 5.5.
  const row = { model: 'claude-opus-5', provider: 'claude', session: 's', sidechain: true, input: 100_000, output: 0, reasoning: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 2_300_000 };
  const finding = advise([row]).find(({ id }) => id === 'subagents-claude-opus-5');
  assert.ok(finding, 'no sub-agent finding');
  close(finding.saving, 1.22);
  assert.match(finding.action, /claude-sonnet-5-5/);
});

test('tiers: PRICING keeps its ids and the corrected rates', () => {
  assert.deepEqual(PRICING.sonnet, { input: 2, output: 10, cache_write: 2.5, cache_read: 0.1 });
  assert.deepEqual(PRICING.fable, { input: 10, output: 50, cache_write: 12.5, cache_read: 0.25 });
  assert.deepEqual(PRICING.haiku, { input: 1, output: 5, cache_write: 1.25, cache_read: 0.1 });
});

test('mergeCall: the 1h share of cache writes is carried and max-merged', () => {
  const calls = new Map();
  const line = (w1) => ({ requestId: 'r', message: { id: 'm', model: 'claude-opus-4-8', usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 3000, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 3000 - w1, ephemeral_1h_input_tokens: w1 } } } });
  mergeCall(calls, line(0)); mergeCall(calls, line(2000));
  assert.equal(calls.get('m|r').usage.cache_creation_1h_input_tokens, 2000);
});

test('costForModel: per-version rates with the 5m/1h split; unknown models stay $0', () => {
  const u = { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 3000, cache_creation_1h_input_tokens: 2000, cache_read_input_tokens: 10_000 };
  close(costForModel('claude-opus-4-8', u), (1000 * 5 + 500 * 25 + 1000 * 6.25 + 2000 * 10 + 10_000 * 0.5) / 1e6, 'opus-4-8');
  close(costForModel('claude-haiku-5-5', u), (1000 * 0.1 + 500 * 0.5 + 1000 * 0.125 + 2000 * 0.2 + 10_000 * 0.01) / 1e6, 'haiku-5-5');
  assert.equal(costForModel('mystery-model', u), 0);
});

// ── End to end: track.mjs and session.mjs price a Haiku 5.5 response with 1h writes.
const MODEL = 'claude-haiku-5-5';
const USAGE = { input_tokens: 1000, output_tokens: 2000, cache_creation_input_tokens: 4000, cache_read_input_tokens: 50_000, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 3000 } };
const EXPECTED = (1000 * 0.1 + 2000 * 0.5 + 1000 * 0.125 + 3000 * 0.2 + 50_000 * 0.01) / 1e6;

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-cost-tracker-5169-')));
const home = join(TMP, 'home');
const project = join(TMP, 'project');
mkdirSync(project, { recursive: true });
const dir = join(home, '.claude', 'projects', encodeProjectPath(project));
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 's.jsonl'), [
  { sessionId: 's', cwd: project, timestamp: '2026-11-28T00:00:00.000Z', type: 'user' },
  { sessionId: 's', cwd: project, timestamp: '2026-11-28T00:00:05.000Z', type: 'assistant', requestId: 'r1', message: { id: 'm1', model: MODEL, usage: USAGE } },
  { sessionId: 's', cwd: project, timestamp: '2026-11-28T00:00:05.000Z', type: 'assistant', requestId: 'r1', message: { id: 'm1', model: MODEL, usage: USAGE } },
].map((l) => JSON.stringify(l)).join('\n') + '\n');
const env = { ...process.env, HOME: home, USERPROFILE: home };
for (const k of ['TRACK_SESSION', 'TRACK_CWD', 'COST_PRICES', 'SESSION_QUIET', 'NODE_OPTIONS']) delete env[k];

test('track.mjs: Haiku 5.5 with 1h writes at its own rates', () => {
  const out = join(TMP, 'track.json');
  const t = spawnSync(process.execPath, [join(HERE, 'track.mjs')], { cwd: project, encoding: 'utf-8', timeout: 15_000, env: { ...env, TRACK_CWD: project, TRACK_DRY_RUN: '1', TRACK_QUIET: '1', TRACK_OUT: out } });
  assert.equal(t.status, 0, t.stderr);
  const rec = JSON.parse(readFileSync(out, 'utf-8'));
  assert.equal(rec.byModel[MODEL].tier, 'haiku');
  close(rec.total_cost_usd, EXPECTED);
});

test('session.mjs: Haiku 5.5 with 1h writes at its own rates', () => {
  const s = spawnSync(process.execPath, [join(HERE, 'session.mjs'), '--format', 'json'], { cwd: project, encoding: 'utf-8', timeout: 15_000, env });
  assert.equal(s.status, 0, s.stderr);
  close(JSON.parse(s.stdout).total_cost_usd, Math.round(EXPECTED * 1e6) / 1e6);
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
