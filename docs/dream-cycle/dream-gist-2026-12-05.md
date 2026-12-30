# Performance SOTA Report — 2026-12-05

TL;DR (2026-12-05): Ruflo's `OpenAIProvider.transformResponse()` silently billed
100% of `prompt_tokens` at the full rate even when OpenAI's automatic prompt
caching discounted part of that request server-side (50% off for
gpt-4o/gpt-4o-mini) — the same bug class already fixed for Anthropic on
2026-11-30 (PR #5200), just never ported to OpenAI. Fixed with a 4-test patch
(+1 post-critique hardening test), 13/13 provider-package tests pass, 0
regressions, independently reproduced by an adversarial critic who also
independently re-verified the 50% discount against OpenAI's live pricing page.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| "Silent and Costly" taxonomy of prompt-cache mis-integration: 120 labeled PRs across 10 open-source agent systems, then a detector (CACHELINT) run on 571 real agent projects flagged 32 cases (0.86 precision), 21 developer-confirmed, 18 led to upstream fixes — including one in Anthropic's own SDK | arXiv:2610.34817 | A |
| OpenAI's official pricing page confirms a 50% cached-input discount for gpt-4o/gpt-4o-mini (standard chat-completions tier); other 2026 model families get 75-95% | developers.openai.com/api/docs/pricing, fetched live 2026-12-05 | A |
| CrewAI had and fixed the *identical* bug: `UsageMetrics.from_provider_dict` excluded Anthropic cache tokens from the billed total — one repro showed a 266x undercount (17 reported vs. 4,526 actually billed) | github.com/crewAIInc/crewAI issues #6768/#6788, PRs #6770/#6771, closed Aug 2026 | A |
| LangGraph/LangSmith has an *unresolved* version of this bug: cost/token attribution diverges between its v2 `astream` and v3 `astream_events` code paths with Anthropic prompt caching; LangChain staff acknowledged the bug same-day, no confirmed fix found | forum.langchain.com thread, Jun 10 2026 | B |
| Microsoft Agent Framework's Bedrock-Anthropic connector dropped cache tokens entirely — a connector-level instance of the same bug class, mirroring an earlier Gemini-connector fix | microsoft/agent-framework issues/PRs #6638/#6639/#6640 (found via search, not independently re-fetched) | B |

This is a real, current, cross-framework failure class, not hypothetical: every
framework that re-derives cost from `input_tokens + output_tokens` without
separately handling the provider's cache fields undercounts or overstates
cost, and it keeps recurring even after a first fix (LangGraph's v2/v3
divergence) or one layer down the stack (MS Agent Framework's connector).

## Ruflo Current Capability

`v3/@claude-flow/providers/src/anthropic-provider.ts` already does this
correctly (`computeAnthropicUsageCost()`, fixed 2026-11-30 PR #5200): Anthropic
reports cache tokens *additively* on top of `input_tokens`, priced at 1.25x
(write) / 0.1x (read) of the base rate. `openai-provider.ts`'s
`transformResponse()` (lines ~427-470) had no equivalent — it never parsed
`usage.prompt_tokens_details.cached_tokens` at all, so `promptCost` was always
`(prompt_tokens/1000) * promptCostPer1k`, ignoring any cache discount OpenAI
actually applied at billing time. Critically, OpenAI's cache semantics differ
structurally from Anthropic's: cached tokens are a **subset** of
`prompt_tokens` (already counted), not additive — the fix had to get this
distinction right, not just copy the Anthropic pattern. `google-provider.ts`
has the identical structural gap (`usageMetadata.promptTokenCount` with no
`cachedContentTokenCount` handling) — disclosed below, not fixed tonight for
lack of an independently-verified current Gemini discount rate.

## Competitor Comparison

| Framework | Cache-token cost-accounting | Confidence |
|---|---|---|
| CrewAI | Had and fixed the identical undercounting bug (Aug 2026) | A |
| LangGraph / LangSmith | Unresolved, staff-acknowledged divergent-code-path bug (Jun 2026) | B |
| Microsoft Agent Framework (AutoGen successor) | Connector-level instance of the same bug class in its Bedrock-Anthropic path | B |
| OpenAI Agents SDK | Structurally immune by API design: `usage.input_tokens_details.cached_tokens` is documented as a subset of `input_tokens`, not a separate additive field a consumer could drop | A |

OpenAI Agents SDK's immunity isn't a solved bug — it's an architecture choice:
any code path (including Ruflo's old one) that assumes OpenAI-style "cached ⊆
input" semantics while actually parsing an Anthropic-shaped additive response
is exactly where this bug class reappears, and vice versa. That distinction
is why this fix couldn't just copy-paste the Anthropic patch.

## Hypothesis

Given an OpenAI `complete()` call via `transformResponse()` whose real API
response includes `usage.prompt_tokens_details.cached_tokens > 0` for a model
with an independently verified cached-rate (gpt-4o/gpt-4o-mini, 50% off per
OpenAI's official pricing page), when the cached subset of `prompt_tokens` is
billed at that discounted rate instead of the full rate, then `promptCost`
should measurably decrease relative to today's undiscounted calculation,
subject to: zero regression to existing provider tests; a response with no
`prompt_tokens_details` field produces byte-identical `usage`/`cost` output to
before the change; no discount is applied for any model without an
independently verified rate (fallback to today's full-rate behavior); and
cached-token counts outside `[0, prompt_tokens]` must never drive cost
negative. Frozen before evaluation; not modified after.

## Benchmarks / Evaluation

Repo convention for this bug class is stash-isolated baseline-vs-candidate
test comparison, not a synthetic benchmark corpus — same as the 2026-11-30 and
2026-12-04 nights.

- New file `openai-cache-usage.test.ts`: 4 tests (3 discriminating: gpt-4o
  50%-discount math, o1-mini full-rate fallback, malformed-input clamp; 1
  control: no-cache-details regression).
- Baseline (`git stash` the fix): 3/4 fail exactly as predicted; the control
  passes vacuously.
- Candidate: full provider-package suite 13/13 pass, 7 skipped (unrelated),
  0 regressions.
- `tsc --noEmit`: 0 errors, clean both ways.
- Reward-hack check: `node plugins/ruflo-metaharness/scripts/mcp-scan.mjs`
  ran clean (3 medium/low findings, same baseline pattern as prior nights, 0
  high) — unlike several recent nights, the local CLI tooling was reachable
  tonight via the plugin scripts directly. Manual diff review found no test
  weakening, no gold-data changes, no cherry-picked runs.

## Darwin Results

Skipped — binary correctness/accounting fix with no tunable continuous
parameter (the 50% discount rate is an external billing fact to verify, not a
policy knob to search over); same reasoning as every correctness-accounting
fix since 2026-11-14.

## SOTA Proof & Witness

Independently reproduced by a fresh-context adversarial critic: own
stash/pop cycle (3/4 fail baseline → pass candidate, matching exactly), own
full-suite run, own `tsc --noEmit` run, own ad-hoc test covering all 6
untested models to confirm the full-rate fallback, own live fetch of OpenAI's
pricing page to independently confirm the 50% discount for gpt-4o/gpt-4o-mini
exactly. Verdict: **CONFIRMED-WITH-CAVEATS** — (1) no clamp against malformed
`cached_tokens` outside `[0, prompt_tokens]`, fixed forward post-critique with
a new discriminating test; (2) the streaming completion path's usage is
estimated, not parsed from the real API, pre-existing and out of scope; (3)
the pre-existing OpenRouter `vendor/model`-alias pricing fallback now also
extends the cached-rate guess to non-OpenAI backends routed through an
OpenAI-model-shaped alias — pre-existing imprecision, not newly introduced,
disclosed not fixed. **Reachability caveat**: nothing in the monorepo
currently depends on `@claude-flow/providers` (confirmed independently by both
this session and the critic via `grep -rl "@claude-flow/providers" --include
package.json`) — the fix is real and correct for the package's own public API
and any direct npm consumer, but doesn't change the shipped CLI train's
behavior today, same caveat class as the 2026-11-25 AttentionCoordinator fix.

Session commit (parent): `c2949a38abfbcd697aceec44a28e2aab90bdbe99`
Issue/PR: see ledger row for numbers once opened.
Witness stamp: computed over this file's final committed content + the
session commit above, published in the PR description (see PR §13,
"Witness") per the repo's standard witness procedure — not embedded here,
since hashing a file that embeds its own hash is circular.
Evaluation receipt identity: `openai-cache-usage.test.ts`, 4 tests (3
discriminating, 1 control), baseline 3/4 fail → candidate 13/13 pass
provider-package-wide, 0 regressions, `tsc --noEmit` clean both ways.

## Scan findings (disclosed, not fixed tonight — DEEP=performance's candidate scored higher)

- **security** (4.65/5): `MCP_TOOL_CAPABILITY`'s `'network'` capability covers
  only `http_fetch` of ~18-20 MCP tool handlers that perform direct outbound
  `fetch()` — traced all 9 remaining sites to their owning tools tonight
  (`seraphina_guidance`, 8 `x_federation_*` tools, `x_federation_join`,
  `agent_execute`/`workflow_execute`, ≥5 `managed_agent_*` tools). No new SSRF
  risk (`service-url.ts` already constrains overrides); this is a
  policy-completeness gap, medium severity, only active under opt-in
  enforcement with `allowNetwork:false`.
- **hive-mind** (3.85/5): the public `handleAppendEntries()` Raft twin's
  "needs a MAJOR-version signature change" deferral (2026-12-04) doesn't hold
  up — optional trailing params are additive, not breaking, and it has zero
  production callers today. `handleInboundRaftMessage()`'s transport-receiver
  branch has the same Log Matching Property gap as the now-fixed legacy path,
  confirmed unreachable (no construction site wires a transport).

## Recommended Next Steps

1. Human review + merge of `dream/2026-12-05-performance`'s OpenAI cache-token
   fix.
2. Port the identical fix to `google-provider.ts` once an independently
   verified (Grade A) current Gemini cached-content-token discount rate is
   found — tonight's research only reached Grade C/unverified for Gemini's
   rate, so it was deliberately not implemented blind.
3. Extend the verified `cachedPromptCostPer1k` table to `o1-preview`/
   `o1-mini`/`o3-mini`/`gpt-4-turbo`/`gpt-4`/`gpt-3.5-turbo` once each model's
   exact cached-rate (if any) is independently confirmed against OpenAI's
   pricing page — today they correctly fall back to the pre-fix full rate
   rather than guess.
