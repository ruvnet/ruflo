# Intelligence SOTA Report — 2026-12-27

TL;DR: `MoERouter.updateExpertWeights()` (`v3/@claude-flow/neural/src/moe-router.ts`) balances expert load by folding a Switch-Transformer-style auxiliary-loss gradient directly into the same buffer (`gradb2`) that carries the REINFORCE reward gradient — functionally correct (verified, not a bug) but structurally exactly the balance/reward gradient interference DeepSeek-V3's bias-only load balancing (arXiv:2408.15664, since adopted by Qwen3/Llama4/Kimi K2) was designed to eliminate. Added an opt-in, additive, default-off `biasBalancing` mode: a per-expert sign-based selection bias, updated from observed load alone (no gradient), fully decoupled from the reward update. Given tonight's STEP 1.1 trigger (15 consecutive dream-cycle PRs unmerged, a human-review backlog, not rejections), this was chosen as the smallest, most reviewable one-file candidate over 3 other viable intelligence-surface findings surfaced tonight.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| ReasoningBank (verdict-judged trajectory memory, the closest conceptual ancestor to Ruflo's own trajectory memory) accepted at ICLR 2026, v2 revised March 2026; measured deltas e.g. WebArena +8.3pp (Gemini-2.5-flash) | arXiv:2509.25140 | A |
| Microsoft Foundry's "procedural memory" (agent-trajectory ingestion + audit + optimizer) is the closest real-world analogue found to Ruflo's RETRIEVE→JUDGE→DISTILL loop, shipped June 2026 | devblogs.microsoft.com/foundry/memory-build2026 | B |
| "EWC Done Right" (CVPR 2026) fixes a vanishing-gradient flaw in the original EWC method — underscores that EWC-style continual learning is still an active, not-yet-robust 2026 research area | arXiv:2603.18596 | A |
| Filtered-ANN "broken connectivity at low selectivity" is independently reconfirmed by two 2026 papers (UC Merced Feb 2026, ETH Zurich) — a smaller, in-file follow-up candidate for HNSW, not pursued tonight | arXiv:2602.11443, arXiv:2507.21989 | B |
| No agent framework (LangGraph, Microsoft Agent Framework, CrewAI, OpenAI Agents SDK) ships DeepSeek-style bias-only routing or EWC at the orchestration layer in 2026 — explained below, not an unexplained gap | WebSearch, see Competitor Comparison | B |

## Ruflo Current Capability

`MoERouter` (8-expert task-routing gate, 384→128→8 network) already computes a Switch-Transformer auxiliary load-balance loss every `route()` call and, since 2026-12-07's PR #5281 (unrelated fix), correctly folds it into the REINFORCE gradient with the right sign and temperature scaling — the gradient math itself was independently re-verified tonight and is correct, not buggy. The candidate adds a second, fully independent balancing mechanism rather than fixing anything. **New finding, disclosed not fixed tonight** (pre-existing, found incidentally while building tonight's Darwin sweep, independently re-confirmed by the adversarial critic from scratch): `computeGiniCoefficient()`/`getLoadBalance().giniCoefficient` divides by `totalRoutings` (route() call count) instead of `sum(routingCounts)` — at the default `topK=2` these differ by 2x, so the reported Gini coefficient is >1 and outside its documented [0,1] range. Orthogonal to tonight's candidate; flagged for a future night.

## Competitor Comparison

| System | Bias-only/decoupled routing balance | Trajectory-learning loop | MMR-diversified retrieval | Evidence |
|---|---|---|---|---|
| LangGraph/LangChain | No — hardcoded supervisor/router patterns | Reflection/meta-prompting edits the prompt, not weights | Yes, shipped, current (`max_marginal_relevance_search`) | A/B |
| Microsoft Agent Framework (AutoGen successor) | No | Foundry procedural-memory + agent-optimizer (closest analogue found) | Not found | B |
| CrewAI | No — LLM-arbitrated confidence-gated `RecallFlow` router (most elaborate retrieval-routing logic found, but opaque) | Similarity-threshold memory consolidation, no verdict-judged replay | Not found | B |
| OpenAI Agents SDK | No | `Sessions`/beta memory store; semantic cross-session memory filled by 3rd parties (Mem0 etc.) | Not found | B |

Rows reading "No" for bias-only routing and EWC are explained, not left blank: DeepSeek's technique balances *token-to-FFN-expert* routing inside one forward pass using a differentiable-adjacent bias term; agent frameworks route *discrete per-turn task/tool dispatch* decisions via an LLM call or hardcoded rule — a different granularity with no analogous bias-update feedback loop, so this is an architectural-layer gap, not a solved-but-unpublished one. EWC is absent because none of these frameworks fine-tune their own persistent weights at the orchestration layer (they sit atop a frozen foundation-model API) — there is nothing for EWC to protect. Ruflo's SONA/MoE combination is one of the few agent systems in this survey with an actual parametric, continually-adapted component, which is why this candidate is a genuine adoption of a differentiating technique rather than catch-up work.

## Hypothesis

Given a synthetic skewed-expert-affinity MoE routing workload, when `MoERouter` is given an opt-in bias-only load-balancing mode (DeepSeek-style) instead of its gradient-shared auxiliary loss, then expert-load balance should improve relative to baseline, subject to: zero behavior change when left at default (off); existing persisted-weights schema stays backward compatible; zero regressions in the existing test suite.

**Result: evaluated, ACCEPT (post-critique).**

## Benchmarks / Evaluation

Real evaluator: vitest, stash-isolated (implementation reverted, new test file kept — a full `git stash` would hide the discriminator instead of failing it).

- Baseline (pre-change `moe-router.ts`): **7/7 new tests fail**, each exactly as predicted (field/behavior doesn't exist yet).
- Candidate: **7/7 new tests pass**; full `@claude-flow/neural` suite **192/192** (185 pre-existing + 7 new), 0 regressions; `tsc --noEmit` clean both ways; no other script in the repo exercises `moe-router.ts` (checked, 2026-12-06 ledger lesson applied).
- Independent adversarial critique (fresh-context subagent, own stash/pop reproduction, own hand-derivation of the softmax/bias-closing-rate math, own 3 extra adversarial scratch scenarios including a 500x-amplified rate and a 2000-call random-reward run): **CONFIRMED-WITH-CAVEATS, all non-blocking** — file now 988 lines (pre-existing 500-line-guideline violation, not introduced by this diff); `resetStats()`/`resetWeights()` asymmetry for `expertBias` now documented in-source post-critique; unclamped bias magnitude is a known, paper-consistent limitation; independently re-found the same pre-existing Gini bug noted above. Production-reachability check: `MoERouter` is live (imported by `hooks-tools.ts`), but every current call site uses `DEFAULT_CONFIG` (`biasBalancing: false`) — this ships capability, not yet behavior, for real callers today.

## Darwin Results

Repository-local bounded sweep (3 generations × 4 candidates, `biasUpdateRate` — the only tunable parameter) over 5 synthetic scenarios (4 forced-skew expert pairs + 1 unskewed control), fitness = 0.35·quality(mean unbiased gate probability of selected experts) + 0.20·balance(1−Gini, computed correctly in-sweep, not via the buggy method above) + 0.45 fixed (latency/cost/reproducibility/safety identical across candidates — additive O(8) logic has the same cost/determinism/safety profile regardless of rate). Baseline fitness 0.649 (quality 0.425, Gini 0.75) → generation-3 winner `biasUpdateRate≈0.0022`, fitness 0.680 (quality 0.254, Gini 0.29) — balance gains outweigh quality losses up to roughly this rate, then reverse. **Winner NOT applied**; shipped default stays the literature-sourced `0.001` (STEP 14 promotion gate, same precedent as 2026-11-18/2026-12-07) — this sweep's fitness weighting is this session's own invented proxy, not a validated downstream task benchmark.

## SOTA Proof & Witness

See Witness section below.

## Recommended Next Steps

1. **Fix `computeGiniCoefficient()`'s wrong denominator** (`totalRoutings` vs `sum(routingCounts)`) — small, self-contained, independently found twice tonight (this session + adversarial critic), a strong one-file candidate for a near-future intelligence night.
2. **A real caller needs to opt into `biasBalancing`** for tonight's capability to have any production effect — recommend piloting it on one `getMoE()` call site in `hooks-tools.ts` with real task-routing data before considering it for the shipped default.
3. **`ReasoningBank.deduplicateMemories()`/`mergePatterns()`** (O(n²), no size cap on `this.memories`, confirmed live/production-reachable) is a stronger-severity but bigger-design-work finding surfaced tonight by the Architecture Reviewer — flagged for a future night with design budget, same precedent as the EdgeMode/RealTimeMode EWC direction already rejected 2026-11-27.

## Witness

- Session commit: `497369ce8b090225285708bc6aaa2e2f89926465`
- Report SHA256: `3d1c9e96547d4e09bc289e20d4c04631f522b67332a7e215771a34716f626f45` (of this file prior to this Witness section's hash values being filled in; see verifier procedure)
- Witness stamp (sha256 of report-hash + session-commit): `e30c4fb2ea8815b4852a1c68648d5848ca1aa56a450cf737b75759332a681e16`
- Evaluation receipt identity: `v3/@claude-flow/neural/__tests__/moe-router-bias-balance.test.ts` (7/7 fail baseline, 7/7 pass candidate, full suite 192/192, independently reproduced byte-identical by adversarial critic).
- Flywheel evidence identity: this gist + tonight's issue/PR body + `.harness/darwin-lineage-2026-12-27.json` + independent adversarial critique (CONFIRMED-WITH-CAVEATS, non-blocking).
- Darwin lineage identity: `.harness/darwin-lineage-2026-12-27.json` (3 gens × 4 candidates, winner not applied).

Verifier procedure: fetch this file at the commit it was added in, compute its SHA256, concatenate with the session commit above, compute SHA256 again — the result must equal the witness stamp.
