# Memory SOTA Report — 2026-12-03

TL;DR: In 2026, LRU-vs-frequency cache-eviction hybrids and contradiction-vs-duplicate detection in agent memory are both active, evidence-backed research areas (HTM-EAR, arXiv:2603.10032; the STALE benchmark, arXiv:2605.06527, showing cosine similarity caps out at AUROC 0.59 for telling a stale fact from a near-duplicate). Ruflo's `@claude-flow/memory` already incorporates the first finding (frequency-aware `CacheManager` eviction, shipped 2026-11-18). Tonight's first candidate — batching that eviction path to amortize scan cost, HTM-EAR-style — was implemented, unit-tested, and then **REJECTED** on decisive evidence: `CacheManager.set()`'s single-item insert API makes the capacity overflow exactly 1 on every real call site, so a batch-eviction primitive can never fire with count>1 in production. Pivoted same night to a smaller, real gap two independent research roles converged on: `LearningBridge.decayConfidences()` has existed and been unit-tested in isolation for weeks, but the one production call site (`AutoMemoryBridge.syncToAutoMemory()`) never called it — so `ruflo init`'s own generated project docs promised "-0.005/hour decay" that never happened. Fixed and evaluated tonight.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| HTM-EAR: importance/usage-weighted batch eviction (~15% of capacity per trigger) beats plain LRU under skewed access (MRR 0.336 vs 0.069, BGL logs) | arXiv:2603.10032 (Feb 2026) — already correctly cited in Ruflo's own `cache-manager.ts` | A |
| STALE benchmark: cosine similarity cannot reliably separate an implicit memory contradiction from a near-duplicate (AUROC 0.59, max precision 0.67) | arXiv:2605.06527 (May 2026) | A |
| Learning-augmented cache replacement for semantic retrieval buffers: classic LRU/LFU fail for agent memory because retrieval quality is continuous, not hit/miss; proposes recency+frequency+similarity hybrid scoring | arXiv:2607.00394 | A |
| Mem0 vs Zep LoCoMo leaderboard dispute (92.5% vs 94.7–75.1% depending whose report) | Mem0 blog vs Zep rebuttal — contradictory, unadjudicated | C |
| Conflict-aware memory for embodied agents: rule-based conflict detection beyond cosine, ~15% planner-accuracy gain | ACL 2026-long-1306 | B |

No agent framework surveyed (LangGraph, AutoGen, CrewAI) publishes an eviction or quantization story at all for their memory layers — not a solved-but-hidden gap, but a genuine one: contradiction/staleness detection specifically is avoided because it needs structured metadata on top of a pure embed-and-retrieve store, which breaks the simplicity those vendors sell.

## Ruflo Current Capability

`CacheManager.selectEvictionVictim()` (`v3/@claude-flow/memory/src/cache-manager.ts:422-463`) already blends LRU recency with normalized `accessCount` over a bounded window when `frequencyWeight>0` (shipped 2026-11-18, default 0/opt-in). `LearningBridge.decayConfidences()` (`learning-bridge.ts:351-392`) ages down confidence on untouched insights — fully implemented, fully unit-tested, but **never invoked by any production caller** until tonight.

## Competitor Comparison

| Project | Memory capability | Confidence | Note |
|---|---|---|---|
| LangGraph | Checkpointer (thread) + pluggable Store (cross-thread) | C | No independent benchmark; vendor docs + May-2026 MongoDB backend announcement |
| AutoGen | Minimal built-in memory, "maximum extensibility" instead | B | Multiple independent sources agree |
| CrewAI | Moved to single Memory API over LanceDB w/ confidence-routed recall | C | Single third-party review, unconfirmed against primary docs |
| Qdrant | 1.5/2-bit asymmetric quantization now, 4-bit roadmapped 2026 | B | Cross-checked across two independent write-ups citing the same release notes |
| mcp-jail/mcp-firewall (OSS) | N/A for memory — not a comparison point here | — | excluded, wrong domain |

Synthesis: no competitor reviewed publishes an eviction-batching or contradiction-resolution story for agent memory at all. Ruflo's `CacheManager` hybrid direction is validated by 2026 literature as the right one, not a workaround.

## Hypothesis

**Rejected (candidate 1):** *Given* `CacheManager`'s capacity-triggered eviction evicts exactly one node per `evictLRU()` call, *when* a new `evictionBatchFraction` parameter lets one call evict a batch instead, *then* amortized eviction latency should improve under sustained capacity pressure. **Falsified before evaluation needed Darwin**: `set()` only ever adds one entry before its `while (cache.size >= maxSize)` loop runs, so the overflow is provably always exactly 1 at every real call site — confirmed empirically (instrumented `cache:eviction` event count stayed at 1 even with `evictionBatchFraction=1`, the most aggressive setting). Implementation reverted; nothing shipped from this path. Useful evidence retained below.

**Accepted (candidate 2, pivoted same night):** *Given* `AutoMemoryBridge.syncToAutoMemory()` already calls `LearningBridge.consolidate()` on session-end/periodic sync, but never calls the already-implemented `decayConfidences()`, *when* `decayConfidences('learnings')` is added right after `consolidate()` (matching the hardcoded namespace `storeInsightInAgentDB()` already writes every insight under), *then* a stale (>1hr untouched) insight's confidence should measurably decay on the next sync, with zero behavior change for any caller that doesn't configure `config.learning`. Frozen before evaluation; not modified after.

## Benchmarks

Not applicable in the benchmark-corpus sense for either candidate — both are reachability/correctness questions, not continuously-tunable parameters, evaluated via stash-isolated discriminating unit tests instead (consistent with precedent for this fix shape since 2026-11-14).

## Evaluation

**evaluated: accepted** (candidate 2). New file `auto-memory-bridge-decay-wiring.test.ts`, 3 tests (1 discriminating + 2 controls). Stash-isolated baseline: discriminating test fails (`backend.update` called 0 times); candidate: all 3 pass (`backend.update` called once with confidence decayed from 0.8→~0.79 on a 2-hour-stale entry). Full `@claude-flow/memory` suite: 754/755 passed both ways outside the new tests (1 pre-existing environmental chmod-as-root failure, independently reproduced byte-identical on both baseline and candidate by the critic). `tsc --noEmit` clean. Diff: 1 added production line + 1 new 112-line test file.

Independent adversarial critique (fresh-context subagent, own stash/pop reproduction, own grep of every `AutoMemoryBridge`/`decayConfidences` call site): **CONFIRMED-WITH-CAVEATS**. Confirmed the namespace match, the no-throw guarantee inside `decayConfidences()`, and that zero existing tests construct `AutoMemoryBridge` with `config.learning` set (so the fix is a provable no-op for all 754 pre-existing tests). One real, disclosed caveat the critique found independently: the *other* half of the same generated-docs sentence ("+0.03 on access") is **also** unwired — `onInsightAccessed()` is called only from test files, never from any production path — so tonight's fix makes only the decay clause true; the access-boost clause remains false. Not fixed tonight; scoped as a follow-up (see Recommended Next Steps).

Reward-hack check: `metaharness harness mcp-scan .` → MEDIUM(3)/0-high, byte-identical to this repo's established baseline (unrelated to this diff — no shell/MCP/policy surface touched). `metaharness harness threat-model .` → clean.

## Darwin Results

Skipped for the accepted candidate — binary wiring fix, no new tunable parameter (`confidenceDecayRate`/`minConfidence` already existed and are unchanged tonight; now that the path is actually reachable in production, a future night could ground a real Darwin sweep over those values once production telemetry exists, rather than a synthetic fitness function invented tonight).

For the rejected candidate, Darwin was never reached — the candidate failed the reachability check before any evaluation phase, which is the correct order (never spend evaluation/Darwin budget on an unreachable change).

## SOTA Proof & Witness

```
Session commit:          c61201eb94c4c47dae03239f0f6da2de43cba23d
Gist SHA-256 (pre-witness): 94162b3284c1af9b8b47ccf844ed07d2562a9bae15bb566d8a4aeecbd53b9a63
Witness stamp:              54aafc747d424fe48788de53acacb752fc04344a37e2a2c2082afeb7a312e933
```

Verifier procedure: fetch this file at the pre-witness commit, compute its SHA-256, concatenate with the session commit above, SHA-256 again — the result must equal the witness stamp.

Evaluation receipt identity: `v3/@claude-flow/memory/src/auto-memory-bridge-decay-wiring.test.ts` stash-isolated run (0→3 passing after fix, discriminating test fails on baseline) + full-package `vitest run` (754/755 both ways, 1 pre-existing env failure byte-identical) + `tsc --noEmit` clean, all independently reproduced by a fresh-context adversarial critic (verdict CONFIRMED-WITH-CAVEATS).

Flywheel evidence identity: no `.claude-flow/flywheel/` store exists in this checkout (consistent with every prior Dream Cycle night) — evidence recorded inline in the linked issue (OBSERVATION/MEASUREMENT/INFERENCE/DECISION/REJECTION).

Darwin lineage identity: n/a this candidate — binary wiring fix, no tunable parameter. (Separately, `.harness/darwin-lineage-2026-11-18.json` remains the repo's one real Darwin run, for `CacheManager.frequencyWeight`; tonight's rejected candidate 1 confirmed that evidence is still correctly un-promoted to the shipped default.)

## Recommended Next Steps

1. Wire `LearningBridge.onInsightAccessed()` into a real read/access production path (currently called only from test files, same "implemented but never invoked" shape as tonight's fix) — the other, still-false half of the `ruflo init`-generated docs claim at `v3/@claude-flow/cli/src/init/executor.ts:2207`. Independently found by tonight's adversarial critic, not addressed tonight.
2. Parametrize `ReasoningBank.detectContradictions()`'s hardcoded `sim>0.8`/`qualityDiff>0.4` thresholds (`v3/@claude-flow/neural/src/reasoning-bank.ts:1236,1241`) as Darwin-tunable config — independently proposed by two research roles tonight before either saw the other's output (deep researcher score 4.25, architecture reviewer score 4.30), and backed by this year's STALE benchmark (arXiv:2605.06527) showing the underlying cosine-ambiguity problem this doesn't solve but makes sweepable. This is the cleanest genuinely-parametric candidate on deck for reviving Darwin's bounded-evolution step, dormant since 2026-11-14.
3. Root-cause-fix `memory compress --quantize`'s CLI/MCP schema mismatch (`v3/@claude-flow/cli/src/commands/memory.ts:1708-1792` vs. the `inputSchema:{properties:{}}` stub at `mcp-tools/memory-tools.ts:1851-1868`) — always prints "Quantization: No"/"Duration: NaNs"; root cause now fully traced (architecture reviewer, score 3.95), not a mystery any more, just unfixed.

**Human review requested. Not merged. Not self-promoted.**
