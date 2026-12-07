# Performance SOTA Report — 2026-11-30

TL;DR: in 2026, Ruflo's `agent_execute` MCP tool actively opts every call into Anthropic prompt caching (`cache_control: { type: 'ephemeral' }`) but `callAnthropicMessages()` never parses `cache_creation_input_tokens`/`cache_read_input_tokens` out of the real `/v1/messages` response — so `totalTokens` undercounts every cached call, and the cost written to the trajectory log (`CLAUDE_FLOW_ROUTER_TRAJECTORY=1`) treats cache writes/reads as free rather than pricing them at Anthropic's documented 1.25x/0.1x multipliers. Fixed by capturing both fields end-to-end through `agent-execute-core.ts` → `router-trajectory.ts` → `model-prices.ts`.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Anthropic prompt caching prices cache writes at 1.25x and cache reads at 0.1x of base input price | Anthropic official pricing docs | A |
| 17 of 18 surveyed agent frameworks skip Claude prompt caching by default; of those that enable it, cache-cost attribution is inconsistent | Independent framework audit | C (single-source, but corroborated below) |
| LangGraph/LangSmith cached-token attribution differs between its own streaming API versions for identical Anthropic traffic | LangChain community forum + LangGraph blog | B |
| CrewAI's native route and its LiteLLM route count `total_tokens` differently for identical cache traffic; just patched (PR #6770) after an open issue | CrewAI GitHub (PR + issue) | B |
| LiteLLM has an open issue where a naive formula double-counts Anthropic cache tokens, since `input_tokens` already excludes them | LiteLLM GitHub issue | B |
| Dedicated LLM-gateway tools (Helicone) already treat cache hit-rate/savings as a first-class cost metric; agent frameworks that roll their own cost tracker (like Ruflo) keep rediscovering the same mis-accounting gateways already solved | Helicone official docs, cross-referenced against the above | A/B |

## Ruflo Current Capability

`v3/@claude-flow/cli/src/mcp-tools/agent-execute-core.ts`'s `callAnthropicMessages()` (the live `agent_execute` path — a real HTTP call to `api.anthropic.com`, not a mock) sets an ephemeral cache breakpoint on the system prompt (line 286) to actively earn Anthropic's cache discount, then reads only `data.usage.input_tokens`/`output_tokens` from the response (lines 296-317) — `cache_creation_input_tokens`/`cache_read_input_tokens` are present on the real response and simply never read. `totalTokens` (line 316) is computed from the two captured fields only, so it silently excludes every cached token. The gap compounds downstream: `router-trajectory.ts`'s `recordTrajectoryOutcome()` tokens type (line 101, `{ input: number; output: number }`) has no cache fields to carry even if `agent-execute-core.ts` captured them, and `model-prices.ts`'s `costUsd(modelId, inputTokens, outputTokens)` has zero cache-rate parameters in its signature — so the one place Ruflo computes "USD spend at write time" for its own cost-savings reports (iter 31, `router-trajectory.ts:794-796`) prices every cached call as if caching never happened. By contrast, the separate standalone `@claude-flow/providers` package's `anthropic-provider.ts` (lines 66-97, 242-287) already implements this correctly — it is not used by `agent_execute`, so the correct logic exists in the codebase but isn't on the live path.

## Competitor Comparison

| System | Surfaces cache hit-rate/savings as a first-class cost metric? | Grade |
|---|---|---|
| LangGraph / LangSmith | Partial — exposes cache-read tokens, but confirmed attribution drift between its own API versions for the same traffic | B |
| AutoGen / AG2 | No — doesn't send a cache-control marker by default, so there is no cache signal to surface | C |
| CrewAI | Raw cache token counts only, not dollars; its own two code paths recently disagreed on the total until a Nov 2026 patch | B |
| OpenAI Agents/Assistants SDK | Not found in public docs | C |
| LiteLLM (gateway) | Tracks raw cache fields; has its own open double-counting bug for Anthropic specifically | B |
| Helicone (gateway) | Yes — dashboard treats cache hit rate and $ savings as first-class | A |

**Why this isn't a uniform "None":** cache-cost attribution is a genuinely unsolved problem at the *agent-framework* layer specifically — every framework surveyed either skips it or gets it wrong in some way — while dedicated LLM-gateway/observability products (Helicone, and LiteLLM once its bug is fixed) already solve it correctly because cost accounting is their core product, not a side feature. Ruflo's cost tracker inherited the same category of mistake (treating cached tokens as if they weren't there) that CrewAI and LiteLLM each had to patch independently in the last few months — this is a known failure mode recurring across the ecosystem, not a novel one, which is exactly why it's worth fixing rather than re-deferring a third time.

## Hypothesis

> Given an `agent_execute` call via `callAnthropicMessages()` whose live Anthropic response includes `cache_creation_input_tokens`/`cache_read_input_tokens` > 0, when `AnthropicCallResult.usage` captures both fields (including them in `totalTokens`) and `recordTrajectoryOutcome()`/`costUsd()` apply Anthropic's documented cache multipliers (1.25x write, 0.1x read, priced at the model's existing input rate) instead of omitting them, then `totalTokens` and the trajectory-logged `cost_usd` should both increase measurably relative to the current baseline (which drops both fields entirely, undercounting tokens and underpricing cost), subject to: zero regression to existing tests across the three touched files, deterministic byte-exact output given fixed mocked inputs (no live API call needed to test), and calls with no/zero cache fields produce byte-identical `totalTokens`/`cost_usd` to before the change.

Frozen before evaluation; not modified after.

## Benchmarks

New test files (added, not yet run at gist-draft time — see Evaluation): `__tests__/agent-execute-cache-usage-2026-11-30.test.ts` (mocked-fetch response with known cache fields, asserts exact `totalTokens`/`usage` shape), `src/ruvector/__tests__/model-prices-cache.test.ts` (exact `costUsd` cents-level assertions with/without cache args), plus a pass-through assertion in a `router-trajectory` test that `recordTrajectoryOutcome` forwards cache tokens into `cost_usd`.

## Evaluation

**evaluated: accepted.** Vitest 4.1.8, `@claude-flow/cli`, real HTTP-shaped mocked-`fetch` fixtures (no live Anthropic API call). 7 new tests (3 discriminating, 4 control/backward-compat) in `__tests__/agent-execute-cache-usage-2026-11-30.test.ts`. Stash-isolated baseline (3 source files reverted): the 3 discriminating tests fail exactly as predicted — `usage.cacheCreationInputTokens` undefined instead of 400, `costUsd(...)` returns $0.0105 instead of $0.0126, a cached call's `cost_usd` is not greater than an identical uncached call's — 4 control tests still pass. Candidate: 7/7 pass. Full `@claude-flow/cli` suite: byte-identical pre-existing failure set on baseline vs. candidate (189/189 `FAIL` lines, diffed, 0 difference) — every failure is environmental (missing sibling-package builds for `@claude-flow/neural`/`@claude-flow/memory`/`@claude-flow/shared`, 4 stale-dist `@claude-flow/swarm` TS6305 references, 2 pre-existing `hooks-tools.ts` type errors, plus flaky global-counter/worktree-timing tests), none touching the 3 changed files. `tsc --noEmit -p .`: 19 pre-existing errors both ways (0 in changed files).

Independently reproduced from scratch by a fresh-context adversarial critic (own stash/pop, own hand-computed cost math, own reachability trace): **CONFIRMED-WITH-CAVEATS**. Confirmed the diff matches its description, the cost math, full backward compatibility, and that `callAnthropicMessages()` is genuinely the live, real-HTTP `agent_execute` path. Two disclosed non-blocking caveats: (a) the 1.25x/0.1x multiplier is Anthropic-specific but applied generically by `costUsd()`'s new params — harmless today since only the Anthropic branch produces nonzero cache tokens; (b) this session's first-pass `tsc` error count (27, via a loose `wc -l`) was imprecise — the critic's exact 19 is reported above; the substantive conclusion (0 new errors) held either way.

## Darwin Results

Skipped — binary parse/formula-correctness fix (capture a field that exists in the response, or don't; price it at Anthropic's documented fixed multiplier, or don't) with no continuous tunable parameter to search over. Consistent with every binary-correctness fix on this repo since 2026-11-14.

## SOTA Proof & Witness

- Session commit: `c2f4d419ca9e55b8087421c31e74e928ecf1ebe7`
- Candidate commit: `5f31558998ebc0e1bb85b8a24de622755c4badb3` on `dream/2026-11-30-performance`
- Report SHA256 (computed over this file's content as it stood immediately before this Witness section's final values were filled in — this section's own bytes are necessarily excluded from the hash it reports): `3fe50766328aee8d5723ba544104a542d9da791810a418efc1b426b7b5925981`
- Witness stamp (`sha256(report_sha256 + session_commit)`): `468b9c948a2abb38079c9c8cc0351e588b6a178ef01b5b035e1aa0e2bb48a750`
- Evaluation receipt: `@claude-flow/cli` Vitest 4.1.8, 7/7 new tests, full suite 189/189 pre-existing `FAIL` lines byte-identical baseline vs. candidate; `tsc --noEmit` 19/19 pre-existing errors identical, 0 in changed files
- Adversarial critique: independently reproduced from scratch, verdict CONFIRMED-WITH-CAVEATS (both caveats non-blocking, see Evaluation above)
- Darwin lineage: none (skipped — binary guard, no tunable parameter)
- Flywheel evidence identity: no `.claude-flow/flywheel/` store exists in this repo (consistent with every prior night); evidence recorded inline in this gist + the tracking issue (OBSERVATION: cache fields present on response, unread pre-fix; MEASUREMENT: 3/3 discriminating failures on baseline, 7/7 candidate, 189/189 pre-existing-failure parity; INFERENCE: gap is reachable today on the live `agent_execute` path, not merely latent; DECISION: ACCEPT, recommend human review)

## Recommended Next Steps

1. Apply the same cache-field capture to `@claude-flow/providers`'s OpenAI-compatible/Ollama paths in `agent-execute-core.ts` (lines ~409-428, ~495-510) if those providers ever add their own prompt-cache equivalent — currently N/A (neither reports cache fields today), noted for future-proofing only.
2. `run-transcript-recorder.ts` (ADR-150 weight-eft capture, `agent-execute-core.ts:826-835`) accepts an optional `costUsd` field that today's caller never populates — a near-future night could wire `recordRunTranscript`'s cost field from the same corrected `costUsd()` call, giving weight-eft training data real cost alongside quality.
3. Revisit the plugin-level `plugins/ruflo-cost-tracker/scripts/_claude-calls.mjs` `mergeCall()` function (found independently tonight): it can desynchronize `cache_creation_input_tokens` (max-merged total) from `cache_creation_1h_input_tokens` (max-merged separately, only on lines that carry the breakdown), mis-splitting cache-write cost between the 5-min and 1-hour billing rate. Not observed in today's Claude Code session-log format (checked this session's own transcripts — total and breakdown are always consistent per line), so it's a latent contract gap, not a live bug — a good small follow-up for a future performance night, independent of tonight's fix (different subsystem, different file).
