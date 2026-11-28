#!/usr/bin/env node
/**
 * Regression guard for ruvnet/ruflo#5169: versioned Claude model ids must
 * resolve to the correct price-book entry and all five published rates.
 *
 * Usage: node plugins/ruflo-cost-tracker/scripts/test-model-prices-5169.mjs
 */

delete process.env.COST_PRICES;
const { downshift, lookup, priceUsage } = await import('./_pricebook.mjs');

let failed = 0;
const assert = (cond, label, detail = '') => {
  if (cond) console.log(`ok: ${label}`);
  else { failed++; console.error(`FAIL: ${label}${detail ? `\n     ${detail}` : ''}`); }
};

const RATE_KEYS = ['input', 'cache_write_5m', 'cache_write_1h', 'cache_read', 'output'];
const cases = [
  ['claude-opus-4-5', 'claude-opus-4-8', [5, 6.25, 10, 0.5, 25]],
  ['claude-opus-4-8', 'claude-opus-4-8', [5, 6.25, 10, 0.5, 25]],
  ['claude-opus-4-8-20260101', 'claude-opus-4-8', [5, 6.25, 10, 0.5, 25]],
  ['claude-opus-4-5@20251101', 'claude-opus-4-8', [5, 6.25, 10, 0.5, 25]],
  ['claude-opus-4-1', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['claude-opus-4-20250514', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['claude-opus-5', 'claude-opus-5', [5, 6.25, 10, 0.5, 25]],
  ['claude-opus-5-5', 'claude-opus-5-5', [4, 5, 8, 0.2, 20]],
  ['anthropic.claude-opus-5-5-v1:0', 'claude-opus-5-5', [4, 5, 8, 0.2, 20]],
  ['claude-opus-5-20260101', 'claude-opus-5', [5, 6.25, 10, 0.5, 25]],
  ['claude-opus-5-50', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['claude-opus-5-500', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['claude-opus-5-v1beta', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['claude-opus-5-20260101beta', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['claude-opus-5[bogus]', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['claude-opus-5-5-beta', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['claude-xopus-5-5', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['claude-opus-50', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['claude-opus-4-5x', 'claude-opus-legacy', [15, 18.75, 30, 1.5, 75]],
  ['anthropic.claude-opus-4-5-20251101-v1:0', 'claude-opus-4-8', [5, 6.25, 10, 0.5, 25]],
  ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-5-5-v1:0', 'claude-opus-5-5', [4, 5, 8, 0.2, 20]],
  ['claude-sonnet-5', 'claude-sonnet-5', [2, 2.5, 4, 0.2, 10]],
  ['claude-sonnet-5-5', 'claude-sonnet-5-5', [2, 2.5, 4, 0.1, 10]],
  ['claude-sonnet-5@20260101', 'claude-sonnet-5', [2, 2.5, 4, 0.2, 10]],
  ['claude-sonnet-5-50', 'claude-sonnet-legacy', [3, 3.75, 6, 0.3, 15]],
  ['claude-sonnet-5-500', 'claude-sonnet-legacy', [3, 3.75, 6, 0.3, 15]],
  ['us.anthropic.claude-sonnet-5-5-20261001-v1:0', 'claude-sonnet-5-5', [2, 2.5, 4, 0.1, 10]],
  ['claude-sonnet-5-5-20261001x', 'claude-sonnet-legacy', [3, 3.75, 6, 0.3, 15]],
  ['claude-haiku-5-5', 'claude-haiku-5-5', [0.1, 0.125, 0.2, 0.01, 0.5]],
  ['claude-haiku-5-5-20261001', 'claude-haiku-5-5', [0.1, 0.125, 0.2, 0.01, 0.5]],
  ['claude-haiku-5-50', 'claude-haiku-legacy', [0.25, 0.3, 0.5, 0.03, 1.25]],
  ['claude-haiku-5-5-v2wat', 'claude-haiku-legacy', [0.25, 0.3, 0.5, 0.03, 1.25]],
  ['claude-haiku-4-5', 'claude-haiku-4-5', [1, 1.25, 2, 0.1, 5]],
  ['claude-fable-5', 'claude-fable-5', [10, 12.5, 20, 1, 50]],
  ['claude-fable-5-20260101', 'claude-fable-5', [10, 12.5, 20, 1, 50]],
  ['claude-fable-5@20260101', 'claude-fable-5', [10, 12.5, 20, 1, 50]],
  ['anthropic.claude-fable-5-v1:0', 'claude-fable-5', [10, 12.5, 20, 1, 50]],
  ['claude-fable-5[1m]', 'claude-fable-5', [10, 12.5, 20, 1, 50]],
  ['claude-fable-5-v1beta', 'claude-fable-5-1', [10, 12.5, 20, 0.25, 50]],
  ['claude-fable-5-1', 'claude-fable-5-1', [10, 12.5, 20, 0.25, 50]],
  ['anthropic.claude-fable-5-1-v1:0', 'claude-fable-5-1', [10, 12.5, 20, 0.25, 50]],
  ['claude-fable-5-2', 'claude-fable-5-2', [8, 10, 16, 0.2, 40]],
  ['claude-fable-5-2@20261001', 'claude-fable-5-2', [8, 10, 16, 0.2, 40]],
  ['claude-fable-5-2-20261001', 'claude-fable-5-2', [8, 10, 16, 0.2, 40]],
  ['claude-fable-50', 'claude-fable-5-1', [10, 12.5, 20, 0.25, 50]],
  ['claude-fable-5-10', 'claude-fable-5-1', [10, 12.5, 20, 0.25, 50]],
  ['claude-fable-5-100', 'claude-fable-5-1', [10, 12.5, 20, 0.25, 50]],
  ['claude-opus-4-8[1m]', 'claude-opus-4-8', [5, 6.25, 10, 0.5, 25]],
];

for (const [model, entryId, rates] of cases) {
  const entry = lookup(model, 'claude');
  assert(entry?.id === entryId, `${model} resolves to ${entryId}`, `got ${entry?.id ?? 'null'}`);
  assert(RATE_KEYS.every((key, i) => entry?.[key] === rates[i]), `${model} has all five rates`,
    `got ${RATE_KEYS.map((key) => entry?.[key]).join('/')}, wanted ${rates.join('/')}`);
}

const worked = priceUsage('claude-opus-4-8', {
  input: 100_000,
  output: 20_000,
  cache_write_5m: 100_000,
  cache_write_1h: 0,
  cache_read: 1_000_000,
}, 'claude');
assert(Math.abs(worked.cost - 2.125) < 1e-9, 'worked Opus 4.8 example costs $2.125', `got ${worked.cost}`);

const haiku55 = priceUsage('claude-haiku-5-5', { input: 1 }, 'claude');
assert(haiku55.approx === true, 'Haiku 5.5 pricing is approximate', `got ${haiku55.approx}`);
const haiku45 = priceUsage('claude-haiku-4-5', { input: 1 }, 'claude');
assert(haiku45.approx === false, 'Haiku 4.5 pricing is exact', `got ${haiku45.approx}`);

const downshifts = [
  ['claude-fable-5-2', 'claude-opus-5-5'],
  ['claude-fable-5', 'claude-opus-5-5'],
  ['claude-opus-5', 'claude-sonnet-5-5'],
  ['claude-sonnet-5', 'claude-haiku-4-5'],
];
for (const [model, expected] of downshifts) {
  const actual = downshift(model, 'claude');
  assert(actual === expected, `${model} downshifts to ${expected}`, `got ${actual}`);
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
