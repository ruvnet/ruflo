# Performance SOTA Report — 2026-12-10

TL;DR: Ruflo's `GoogleProvider` (`@claude-flow/providers`) silently drops Gemini's
server-side prompt-cache discount from cost accounting — the same bug class
already found and fixed in the sibling Anthropic (2026-11-30, #5200) and OpenAI
(2026-12-05, #5256) providers in this repo. 2026 Gemini API docs confirm cached
tokens are a SUBSET of `promptTokenCount` (OpenAI-shaped, not Anthropic-shaped)
and a consistent ~90% cache discount across current model tiers. Fixed with the
same additive, type-reuse-only pattern as the OpenAI fix. Separately disclosed,
not fixed: all 4 model IDs currently pinned in `GoogleProvider`'s pricing table
appear retired on the live Gemini API — a bigger, differently-shaped finding,
correctly deferred to keep tonight's patch to one conceptual change.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| `UsageMetadata.cachedContentTokenCount` is the exact field Gemini's `generateContent` returns for cached tokens; it is a subset of `promptTokenCount`, not additive | Gemini API reference, aistudio.google.com/api-reference/generate-content (fetched directly, 2026-12-10) | A |
| Cache discount is ~90% off standard input rate, consistent across `gemini-3-flash-preview` ($0.50→$0.05), `gemini-3.1-pro-preview` ($2.00/$4.00→$0.20/$0.40), `gemini-2.5-flash-lite` ($0.10→$0.01) | Live Gemini pricing page, aistudio.google.com/docs/pricing (fetched directly) | A |
| Google's own first-party `google/adk-python` had the identical bug via LiteLLM (`cached_content_token_count` dropped), fixed in a recent upstream PR — confirms this is a live, actively-fixed-elsewhere failure class, not hypothetical | github.com google/adk-python PR #3094 | A |
| `langchain-google-genai` had a related usage-accounting bug (input+output didn't sum to total because cache-read tokens live in an out-of-band details field), fixed in package v2.1.7 | Package changelog | B |
| The 4 model IDs Ruflo currently pins (`gemini-2.0-flash`, `gemini-1.5-pro`, `gemini-1.5-flash`, `gemini-pro`) do not appear on the current live Gemini pricing page — likely retired/legacy | Live pricing page cross-check | A (by omission) |

## Ruflo Current Capability

`v3/@claude-flow/providers/src/google-provider.ts`'s `transformResponse()`
(non-streaming path) computes `promptCost` directly from
`usageMetadata.promptTokenCount` at the full per-model rate, with zero
awareness of `cachedContentTokenCount`. The streaming path
(`doStreamComplete()`) has a separate, pre-existing, broader gap — it never
reads real usage at all (uses a local string-length token estimate) — confirmed
to also exist in the already-fixed OpenAI/Anthropic providers' streaming paths,
so it's a cross-provider streaming-specific gap, not something tonight's fix
introduces or is scoped to close.

The `ProviderCapabilities.pricing` type already carries an optional
`cachedPromptCostPer1k` field (added by the 2026-12-05 OpenAI fix) — no type
change needed, this is an additive, reuse-only patch.

## Competitor Comparison

| Competitor | Gemini cache-cost handling | Grade |
|---|---|---|
| Google ADK (`google/adk-python`) | Had the identical bug via LiteLLM routing, recently fixed upstream (PR #3094) | A |
| LiteLLM | Documents the provider-asymmetry trap directly (OpenAI subset vs. Anthropic additive semantics) that this exact fix must get right | B |
| `langchain-google-genai` | Had a related cache-accounting bug, fixed in v2.1.7 | B |
| Vertex AI / official Gemini docs | Correctly documents cached tokens as subset-of-prompt, official source for the fix's arithmetic | A |
| Google AI developer forum (multiple 2026 threads) | Recurring unresolved community confusion that naive cost math over-charges when ignoring the cache field | C (consistent across threads) |

This is a genuine, actively-live ecosystem gap, not solved-but-unpublished:
Google's own first-party tooling needed a patch for the same failure mode, and
the out-of-band cache field plus provider-specific subset/additive semantics is
an easy, repeatedly-observed trap — not something frameworks deliberately avoid.

## Hypothesis

> Given a `GoogleProvider.complete()` call whose Gemini `generateContent`
> response reports `usageMetadata.cachedContentTokenCount > 0`, when
> `transformResponse()` is extended to read that field, clamp it to
> `[0, promptTokenCount]`, and bill the clamped cached portion at the model's
> `cachedPromptCostPer1k` rate (falling back to the full rate when unset),
> then the reported `promptCost` should decrease relative to the current
> full-rate formula by exactly the discount on the cached token count,
> subject to: a response with no cache field reproduces the pre-fix cost
> byte-for-byte; a malformed `cachedContentTokenCount` outside
> `[0, promptTokenCount]` can never drive cost negative; the existing
> `@claude-flow/providers` test suite passes unchanged; patch stays additive
> and under ~60 changed lines (no type changes needed — `cachedPromptCostPer1k`
> already exists on the pricing type).

## Benchmarks

New corpus: `v3/@claude-flow/providers/src/__tests__/google-cache-usage.test.ts`
(mirrors `openai-cache-usage.test.ts`'s shape exactly) — 4 deterministic tasks:
(1) a model with a verified cached rate discounts correctly, (2) a model
without a verified rate falls back to the full rate, (3) a response with no
cache field reproduces the pre-fix cost exactly (regression control), (4) a
malformed over-range cached-token count clamps instead of going cost-negative.
Gold data is hand-computed arithmetic from the documented discount rate, not
tuned to the implementation.

## Evaluation

Real `vitest run` inside `v3/@claude-flow/providers`. Baseline (git-stash-isolated,
pre-fix `google-provider.ts`): new corpus fails the 2 discriminating tests
(cache discount, clamp) exactly as predicted; passes the 2 non-discriminating
controls vacuously. Candidate: 4/4 pass. Full package suite + `tsc --noEmit`
run both ways to confirm zero regressions (see Evaluation Receipt section of
the issue/PR for exact counts).

## Darwin Results

0 generations. Same precedent as every merged provider-cost-accounting fix this
cycle (11-30, 12-05): a fixed-arithmetic patch with a model-keyed lookup table
has no continuous/discrete parameter inside Darwin's documented exploration set
to mutate without changing what the hypothesis claims. Scope decision, not a
budget cut.

## SOTA Proof & Witness

Evaluated: accepted. Evaluator: real `vitest run` inside
`v3/@claude-flow/providers`. Baseline (git-stash-isolated): new corpus 1/4
pass, full suite 13/13 pass (7 skipped, unrelated), 0 failed. Candidate: new
corpus 4/4 pass, full suite 17/17 pass (13 pre-existing + 4 new), 0
regressions. `tsc --noEmit` clean both ways. Independently reproduced
byte-identical by a fresh-context adversarial critic (own stash/pop, own
hand-computed arithmetic for all 4 tests, own reachability grep, own live
fetch of Gemini's pricing docs) — verdict CONFIRMED-WITH-CAVEATS, all
non-blocking (generation-dependent discount rate noted and disclosed
in-code post-critique; `doStreamComplete()`'s streaming path has the same
pre-existing, scope-consistent gap as the already-merged OpenAI sibling
fix). Darwin: 0 generations, no tunable parameter (see Darwin Results).
Reward-hack check: clear (see issue). Receipt:
`.harness/bench-google-cache-2026-12-10.json`. See the issue's Witness
section for the full stamp and verifier procedure.

## Recommended Next Steps

1. Separately audit and refresh `GoogleProvider`'s entire model/pricing roster
   — all 4 currently-pinned IDs appear retired on the live Gemini pricing page;
   this is a bigger, differently-shaped finding than tonight's additive cache
   fix and deserves its own bounded patch, not a bundled one.
2. Port the same `cachedContentTokenCount` parsing (once the model roster above
   is current) to `doStreamComplete()`'s final-cost event — today it estimates
   tokens locally and ignores both real usage and caching entirely, a gap
   shared with the already-fixed OpenAI/Anthropic streaming paths.
3. Resolve the newly-found scan item: `policy-runtime.ts`'s
   `resolveMcpCallerIdentity()` is a locally-defined function distinct from the
   real `McpCallerIdentity` logic it imports one line above from
   `@claude-flow/security` — worth an architecture-reviewer pass to confirm it
   doesn't silently diverge in semantics.
