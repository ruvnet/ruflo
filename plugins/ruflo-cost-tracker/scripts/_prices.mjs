// _prices.mjs — single source of truth for cost-tracker model pricing.
//
// Iter 31 of ADR-149 router work consolidated 5 scripts' worth of pricing
// into one module. This is the cost-tracker plugin equivalent: track.mjs
// and counterfactual.mjs both maintained identical PRICING tables, and
// bench.mjs has its own ANTHROPIC_PRICING. When pricing changes, drift
// across scripts is the failure mode. One module prevents that.
//
// Underscore-prefix filename signals "library, not a CLI entry" — smoke.sh
// uses `scripts/*.mjs` for the CLI surface check, but reaches this file
// only through the `parses cleanly` step (still valid).

// USD per 1M tokens, per tier. DERIVED from data/prices.json (see _pricebook.mjs),
// the one dated, sourced price table; nothing here hard-codes a rate any more.
// Each tier is one representative model of that family; cache_write is the 5-minute rate.
// PRICING is the per-tier baseline for counterfactual.mjs (multi-baseline analysis over
// aggregated tokens, so it cannot apply Haiku 5.5's per-request prompt-length tiers).
// track.mjs and session.mjs price each response at its own model id via costForModel,
// with the 5m/1h split, as the multi-provider ledger (ledger.mjs) does.
import { loadBook, priceUsage } from './_pricebook.mjs';

const tierOf = (id) => {
  const m = loadBook().models.find((entry) => entry.id === id);
  return { input: m.input, output: m.output, cache_write: m.cache_write_5m, cache_read: m.cache_read };
};
export const PRICING = {
  haiku:  tierOf('claude-haiku-4-5'),
  sonnet: tierOf('claude-sonnet-5-5'),
  opus:   tierOf('claude-opus-5-5'),
  fable:  tierOf('claude-fable-5-1'),
};

/** Map a model id to one of `haiku | sonnet | opus | fable | unknown`. */
export function modelTier(model) {
  if (!model) return 'unknown';
  const m = String(model).toLowerCase();
  if (m.includes('haiku')) return 'haiku';
  if (m.includes('sonnet')) return 'sonnet';
  if (m.includes('opus')) return 'opus';
  if (m.includes('fable')) return 'fable';
  return 'unknown';
}

/**
 * Compute USD cost for one Claude response at its own model's rates (#5169):
 * each version has its own price-book row, so Haiku 5.5 is not billed as
 * Haiku 4.5 nor Fable 5.2 as Fable 5.1. Writes are split 5m / 1h when the
 * usage carries `cache_creation_1h_input_tokens` (see _claude-calls.mjs);
 * the rest is priced as 5-minute writes, as the ledger does. A model with no
 * row falls back to its tier's rates (0 for `unknown`).
 * usage: { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, cache_creation_1h_input_tokens? }
 */
export function costForModel(model, usage) {
  if (!usage) return 0;
  const written = usage.cache_creation_input_tokens || 0;
  const w1 = Math.min(written, usage.cache_creation_1h_input_tokens || 0);
  const priced = priceUsage(model, {
    input: usage.input_tokens || 0, output: usage.output_tokens || 0,
    cache_read: usage.cache_read_input_tokens || 0, cache_write_5m: written - w1, cache_write_1h: w1,
  }, 'claude');
  return priced.priced ? priced.cost : costForUsage(modelTier(model), usage);
}

/**
 * Compute USD cost for a usage record at a given tier.
 * usage: { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens }
 */
export function costForUsage(tier, usage) {
  const p = PRICING[tier];
  if (!p || !usage) return 0;
  return (usage.input_tokens || 0) / 1e6 * p.input
       + (usage.output_tokens || 0) / 1e6 * p.output
       + (usage.cache_creation_input_tokens || 0) / 1e6 * p.cache_write
       + (usage.cache_read_input_tokens || 0) / 1e6 * p.cache_read;
}

/**
 * Compute USD cost for a tokens-bundle (totals already summed) at a given tier.
 * tokens: { input, output, cache_write, cache_read }
 * Used by counterfactual analysis where tokens are aggregated across models
 * before applying a single baseline tier's pricing.
 */
export function costAtTier(tokens, tier) {
  const p = PRICING[tier];
  if (!p) return 0;
  return (tokens.input / 1e6) * p.input
       + (tokens.output / 1e6) * p.output
       + (tokens.cache_write / 1e6) * p.cache_write
       + (tokens.cache_read / 1e6) * p.cache_read;
}
