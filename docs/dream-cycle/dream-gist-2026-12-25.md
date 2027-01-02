# Performance SOTA Report — 2026-12-25

TL;DR: `ReasoningBank.consolidate()` (`v3/@claude-flow/hooks/src/reasoningbank/index.ts`) deduplicates short-term guidance patterns with a plain O(n²) all-pairs `cosineSimilarity` scan, even though the class already builds and maintains a real HNSW index that `searchPatterns()` three lines above already uses for exactly this kind of near-neighbor lookup — a genuine, production-reachable bug (a 60-second background daemon tick). The obvious 2026 fix — replace the all-pairs scan with per-pattern HNSW candidate queries — was implemented, tested for correctness (all green), and then **measured and rejected**: real wall-clock benchmarks (fresh instance per trial, non-colliding embeddings, N=300→4000) show the HNSW-query version is *slower* than the O(n²) baseline at every tested size, including 4x the default `maxShortTerm=1000`. Per-call async/native-boundary overhead of N individual HNSW queries dominates; a diagnostic isolating 1000 raw `HNSWIndex.search()` calls alone took ~548ms — essentially the whole candidate's wall-clock. **A rejected hypothesis with real evidence is still a successful Dream Cycle night** (per this routine's own invariants) — the bug is real, the obvious fix is wrong, and that's now documented rather than silently assumed.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| LangGraph's `SqliteSaver` docs explicitly warn against single-writer state stores for concurrent agent graphs, recommending `AsyncSqliteSaver`/`PostgresSaver`/Redis instead | docs.langchain.com/oss/langgraph/checkpointers (2026) | B |
| MAFBench (arXiv 2602.03128, Feb 2026): multi-agent framework design choices alone can swing coordination latency >100x and crash success rate from >90% to <30% | arXiv:2602.03128 | A |
| MPAC protocol paper (arXiv 2604.09744): redesigned agent coordination cut overhead ~96% (68.65s→3.02s) in its own benchmark | arXiv:2604.09744 | B (authors' own benchmark) |
| OWASP MCP Security Cheat Sheet's MCP03:2025 "Tool Poisoning/Rug Pull" guidance (hash-pin tool definitions) — already shipped in Ruflo 2026-12-11, still genuinely unsolved across LangGraph/AutoGen/CrewAI/OpenAI Agents SDK per competitor research | OWASP MCP Security Cheat Sheet; competitor-analyst research, 2026 | B |

## Ruflo Current Capability

`ReasoningBank` (`v3/@claude-flow/hooks/src/reasoningbank/`) builds a real HNSW index (`@claude-flow/memory`'s `HNSWIndex`, M=16, efConstruction=200) and uses it for pattern search (`searchPatterns()`). `consolidate()` — run every 60s by `HooksLearningDaemon` and directly via `npx ruflo guidance consolidate` — never used it for its own dedup pass, instead running a nested-loop all-pairs comparison over every live short-term pattern (up to `maxShortTerm=1000` by default). Confirmed production-reachable via the registered `consolidate` background worker and the CLI path (not test-only code).

## Competitor Comparison

| System | Automatic complexity-based cheap↔expensive model routing | Vendor-published consensus/coordination-overhead benchmark |
|---|---|---|
| LangGraph / LangChain | No — manual per-node model config; LangSmith tracks cost post-hoc | No — third-party academic benchmarks (MAFBench, MPAC) fill the gap |
| AutoGen (Microsoft) | N/A — frozen in maintenance mode since 2025-10-02; investment moved to Microsoft Agent Framework (GA 2026-04) | N/A |
| CrewAI | Manual only — docs show hand-assigning cheaper models per role, no classifier | No |
| OpenAI Agents SDK | No — manual per-agent handoff model assignment | No — billing docs note costs must be summed manually across sub-agent calls |

None of the four mainstream frameworks ship an automatic HNSW-vs-brute-force-style decision for their own internal state/dedup bookkeeping either — this looks like deliberate scope (stay an orchestration layer, leave storage-engine choices to the user), not a solved-but-unpublished gap, and it's exactly the trap tonight's candidate fell into: assuming "the fancier index is always faster" without measuring the actual call pattern.

## Hypothesis

Given a long-running Ruflo hooks daemon (60s `consolidate` tick) or `guidance consolidate` CLI invocation accumulating short-term patterns up to `maxShortTerm` (default 1000), when `ReasoningBank.consolidate()`'s O(n²) all-pairs dedup scan is replaced with per-pattern HNSW-index candidate queries (self + up to a configurable `dedupCandidateK` nearest neighbors, falling back to the original scan on any HNSW failure), then `consolidate()` wall-clock latency should improve relative to the O(n²) baseline at realistic pattern counts, subject to: deduplication must still remove the lower-quality half of every pair above `dedupThreshold` (verified via 4 new tests, all passing both before and after — this invariant held), HNSW index capacity must still be freed on every removal exactly as today, and the full `@claude-flow/hooks` suite must show zero regressions (156/156 passed, 0 regressions, `tsc --noEmit` clean).

**Result: REJECTED.** The invariants held, but the primary metric (latency) regressed instead of improving.

## Benchmarks / Evaluation

Real evaluator: wall-clock (`performance.now()`), 3 trials per N, **fresh `ReasoningBank` + fresh real `HNSWIndex` instance per trial** (a first-draft benchmark reusing one instance across trials produced misleading flat numbers — later trials were cheap only because the first trial had already removed everything there was to dedup; caught and fixed before drawing any conclusion). Non-colliding pseudo-random 384-dim embeddings (`duplicatesRemoved=0` every trial), isolating pure scan cost from removal cost. Full evidence: `.harness/bench-reasoningbank-consolidate-dedup-2026-12-25.json`.

| N | Baseline (O(n²)) median ms | Candidate (HNSW, efSearch=100) median ms | Ratio |
|---|---|---|---|
| 300 | 63.2 | 194.8 | 3.1x slower |
| 1000 | 511.3 | 1307.3 | 2.6x slower |
| 2000 | 2642.9 | 3583.3 | 1.36x slower |
| 4000 | 11758.0 | 12978.1 | 1.1x slower |

Lowering `hnswEfSearch` 100→16 cut candidate time at N=1000 to ~470ms (vs. baseline 511ms — rough parity, still not a clear win). Diagnostic: 1000 raw `HNSWIndex.search()` calls alone (efSearch=16, no comparison logic) took ~548ms — essentially the entire candidate wall-clock. **Root cause**: per-call async/native-boundary crossing cost for N *individual single-query* HNSW lookups dominates; this is a fundamentally different access pattern from the repo's own documented HNSW-vs-brute-force crossover (one bulk query against a large pre-built index), which this finding does not contradict but also doesn't benefit from. The ratio does narrow with N (right complexity shape, consistent with a real but large additive per-call constant), suggesting a true crossover exists somewhere well beyond 4x the default `maxShortTerm` — not confirmed tonight, not worth chasing further under STEP 0.6's budget.

Correctness: 4 new tests (HNSW-path exercised directly via real-`HNSWIndex` injection, since `AgentDBAdapter.initialize()` hangs indefinitely in this sandbox for unrelated reasons — confirmed via a standalone script, flagged separately below) all passed both as designed and against the reverted baseline (the one true discriminator — spy-call-count — correctly failed on baseline as predicted; the 3 correctness/control tests passed vacuously on baseline too, as expected). Full package suite: 156/156 passed with the fix applied, 0 regressions; `tsc --noEmit` clean. **The fix was reverted before commit** — shipping a measured regression would violate this routine's own invariants.

**Independent adversarial critique** (fresh-context subagent, own build, own fix re-application, own revert, own HNSWIndex-injection workaround for the same AgentDB hang): **CONFIRMED**. Independent N=1000 numbers: baseline 501.2ms, candidate (efSearch=100) 1263.3ms (≈2.5x slower, matching this session's ≈2.6x), candidate (efSearch=16) 520.6ms (near-parity, matching), raw-search-only diagnostic 432.5ms (≈83% of candidate wall-clock). No arithmetic or methodology error found; noted that neither session's trial ordering controls for JIT/GC warm-up, but any such bias would disadvantage baseline (run first), which would only strengthen the REJECT conclusion, not undermine it.

## Darwin Results

Not run. Darwin evolves a candidate that already beats baseline; this one didn't, so there was nothing to bound-optimize. The `efSearch` micro-tuning above was done by hand as a quick sanity check, not a full Darwin sweep.

## SOTA Proof & Witness

See the Witness section below.

## Recommended Next Steps

1. **Do not re-attempt "just query HNSW per-pattern" for `consolidate()` dedup** — this is now a measured, disclosed negative result (same spirit as this repo's precedent of recording failed Darwin mutations). A future attempt would need a genuinely different shape: a single batched/vectorized candidate-generation call (if `@claude-flow/memory`'s `HNSWIndex` ever exposes one) rather than N sequential single-vector queries, or a size-gated strategy only above an empirically-confirmed crossover (likely well beyond N=4000, not found tonight).
2. **`v3/@claude-flow/cli/src/mcp-tools/task-tools.ts`'s task/agent/claims/workflow JSON stores** (a second DEEP=performance candidate from tonight's research, not pursued): every `task_update`/`task_create` MCP call does a full-file read+rewrite (double `fsync` + atomic rename) under one coarse lock, O(T) in total historical task count with no archiving. Production-reachable via this repo's own documented 6-8-agent swarm default. Smallest fix: archive completed/cancelled tasks past a horizon in `task-tools.ts` alone (~80-150 lines, one file, no `@claude-flow/memory`/`cli-core` touch).
3. **`v3/plugins/financial-risk/src/mcp-tools.ts`'s `compliance-check` tool uses `Math.random()`** to fabricate AML-check and Basel III capital-adequacy results (ignores its own `entity` argument) — directly contradicts the plugin's README claims of regulator-grade explainability (SEC/FINRA/Basel III). Trivially testable (call twice with identical input, assert non-determinism) and small to fix (determinism, not full compliance logic). Strong candidate for a near-future vertical-applications or security night.

## Witness

- Session commit: `497369ce8b090225285708bc6aaa2e2f89926465`
- Report SHA256: `56bb94c3a4610e4c12d0e9bf961fca382943a278b8b10811624f88058ac8d1f8`
- Witness stamp (sha256 of report-hash + session-commit): `ca13d9b4704e16820c1b403f5e818bc47cc4378a5e9fc8973174e9ac901cdc9f`
- Evaluation receipt identity: `.harness/bench-reasoningbank-consolidate-dedup-2026-12-25.json`; full `@claude-flow/hooks` suite 156/156 with fix applied, 0 regressions, `tsc --noEmit` clean; independent adversarial critique attempted this session (see issue for verdict).
- Flywheel evidence identity: this gist + `.harness/bench-reasoningbank-consolidate-dedup-2026-12-25.json` + tonight's issue/PR body (fix reverted, not merged — REJECT).
- Darwin lineage identity: n/a — not run (candidate rejected before the bounded-evolution stage).

Verifier procedure: fetch this file at the commit it was added in, compute its SHA256, concatenate with the session commit above, compute SHA256 again — the result must equal the witness stamp.
