# Performance SOTA Report — 2026-12-20

TL;DR: In 2026, the dominant SOTA theme for multi-agent/RAG performance is workflow-level
scheduling and KV-cache persistence (SAGA, HexAGenT, Continuum, Helium) — all large,
infra-level changes Ruflo has already captured as "Proposed" ADRs (351/356/360/363/370) too
big to ship in one night. Underneath that, a smaller, well-established SOTA pattern —
parallelizing independent multi-query RAG fan-out instead of awaiting each query
sequentially — was sitting unapplied in Ruflo's own `SmartRetrieval.smartSearch()`. Tonight
wires it: a ~5-line, single-file, zero-behavior-change concurrency fix.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Parallel multi-query fan-out in multi-hop RAG reduces serial retrieval rounds and improves EM (45.59→50.45 on 2WikiMultihopQA) | RAG-R1, arXiv:2507.02962 | C (single paper) |
| Independent parallel retrieval across sources pays only the cost of the slowest source, not the sum — the general fan-out cost model | Agentic-AI systems guide, arXiv:2606.24937 | C (engineering guide; underlying claim is basic distributed-systems fact) |
| A 2026 production RAG-fusion deployment found *more* query variants can hurt relevance without a latency win — argues for parallelizing the variants you already generate, not generating more | Dell Technologies, arXiv:2603.02153 | B (named production deployment) |
| Workflow-level agent scheduling (SAGA/HexAGenT/Continuum/Helium) is the larger 2026 SOTA direction, already captured in Ruflo's own Proposed ADR-351/356/360/363/370 and correctly deferred as too large for one night | arXiv:2605.00528, 2605.16637, 2511.02230, 2603.16104 | C (preprints, context only — not re-proposed tonight) |

## Ruflo Current Capability

`v3/@claude-flow/memory/src/smart-retrieval.ts`'s `smartSearch()` implements a 5-phase
LongMemEval-derived retrieval pipeline (ADR-090): query expansion, multi-query fan-out +
Reciprocal Rank Fusion, recency boost, MMR diversity, session round-robin. `multiQuery`
defaults to `true` and `defaultQueryExpansions` produces up to 3 variants per call — but
Phase 1's fan-out loop `await`ed each variant's `search()` call one at a time, paying
sum(latency) across variants instead of max(latency), even though every variant call is
independent, read-only, and stateless (RRF fusion already treats each variant's result list
as an unordered input keyed by array position, not by completion order). Production caller:
`v3/@claude-flow/cli/src/mcp-tools/memory-tools.ts`'s `memory_search` MCP tool (`smart: true`
path), wrapping a stateless `searchEntries()` AgentDB/HNSW lookup with no shared mutable
state or rate limiter — safe to parallelize.

## Competitor Comparison

| Framework | Prompt caching | KV-cache reuse across turns | Memory eviction beyond LRU | Cost-aware routing |
|---|---|---|---|---|
| LangGraph | Yes, explicit breakpoints + implicit, 49-80% reported savings (B) | Relies on provider prefix cache, breaks on mid-thread edits | Summarize-then-evict (`SummarizationMiddleware`) + checkpointer/store split (B) | No first-party router (left to model-client layer) |
| AutoGen (Microsoft) | Exact-match whole-call caching only (DiskCache/Redis/CosmosDB) — not provider prompt-prefix caching (B) | None documented | **None** at the AutoGen layer — `ChromaDBVectorMemory` exposes only top-k/threshold, no cap/TTL/decay (B) | No first-party router |
| CrewAI | No first-party feature; community-only Anthropic wiring | None found | **Most sophisticated of the four**: semantic + recency-decay (30-day half-life) + LLM-judged importance + consolidation (A, official docs) — still no TTL/hard cap | Unverified blog claim of per-step model tiering (C) |
| OpenAI Agents SDK | Yes, on by default, explicit breakpoints, up to 90% discount claimed (A) | Session-level prefix reuse, invalidated by `context_management` compaction | Compaction (summarize older turns) — official (A) | "Auto" Instant/Thinking routing exists but is latency/quality-driven, not $-cost-tier (B) |

Why this comparison doesn't fully explain tonight's finding: none of the four frameworks'
*public* docs discuss whether their own internal multi-query fan-out (where they have one) is
parallelized — this is an implementation-detail question below what vendor docs usually
disclose, so the competitor table above is included for the surrounding caching/eviction
context rather than as direct evidence for the fan-out fix itself. The fan-out fix's own
grounding is the RAG-R1/production-deployment literature above, not a competitor-parity claim.

## Hypothesis

Given `smartSearch()` called with `multiQuery` enabled (default) and `defaultQueryExpansions`
producing 2+ variants, when the per-variant fan-out loop is changed from sequential
`await`-in-a-`for`-loop to `Promise.all(variants.map(...))`, then `smartSearch`'s own
wall-clock latency contribution from the fan-out phase should drop from approximately
sum(per-variant latency) to approximately max(per-variant latency), subject to: (1) fused
output (RRF → recency → MMR → session diversity) must be byte-identical regardless of
variant-call resolution order; (2) zero regression in the existing
`@claude-flow/memory` test suite; (3) no behavior change on the `multiQuery=false` single-call
path.

## Benchmarks

Real evaluator: `vitest run` in `v3/@claude-flow/memory` (vitest 2.1.9, installed into an
isolated scratch directory since this checkout's `node_modules`/`dist` are unbuilt — same
recurring "local CLI unbuilt" limitation noted on many prior nights, e.g. 2026-11-23/11-28/
12-01/12-02/12-06/12-07/12-15).

2 new tests added to `smart-retrieval.test.ts`'s existing `describe('smartSearch — multi-query
fan-out')` block: 1 discriminating (asserts variant calls overlap in time via an in-flight
counter + elapsed-time bound), 1 control (asserts RRF-fused output is unchanged when one
variant is artificially slower than another, i.e. resolves out of request order).

Stash-isolated baseline (source fix reverted, new tests kept): discriminating test fails
exactly as predicted — `maxInFlight` 1 vs expected ≥2 variants overlapping; 18/19 other tests
in the file pass vacuously. Candidate: 19/19 pass.

Full package suite: 517 passed / 12 failed (candidate) vs. 516 passed / 13 failed (baseline)
— the +1 pass / -1 fail is exactly the discriminating test flipping; the other 21 failing
test files are identical on both sides (missing `sql.js`/`agentdb`/`@claude-flow/security`
native/workspace deps in this minimal scratch install — a pre-existing environmental gap,
not caused by this diff). Standalone `tsc --noEmit --skipLibCheck` on the changed file: clean
(full-workspace `tsc` unavailable for the same environmental reason).

## Evaluation

Independently reproduced by a fresh-context adversarial critic, which rebuilt its own test
harness from scratch and ran everything itself: baseline (source fix stashed) 1 failed/18
passed (same `maxInFlight=1` failure), candidate 19/19, concurrency test re-run 5x with no
flake, the package's other two `smartSearch`-calling test files 7/7 unaffected. It verified
`Promise.all`'s order-preservation by reading `reciprocalRankFusion` directly (keyed by array
index, never completion order) rather than on faith, and traced the one production caller's
chain (`memory-tools.ts` → `searchEntries` → `ensureRabitqIndex`) for a shared-state race —
found a check-and-set guard on a module-level singleton, safe since JS has no `await` between
check and set, not actually racy despite looking plausible at first.

**Adversarial Evaluator verdict: CONFIRMED-WITH-CAVEATS.** No reward-hacking signal (no
weakened test/threshold/gold-data, both new tests additive). Non-blocking caveats: (1) the
fix trades sequential latency for simultaneous peak resource load (N concurrent `sql.js`
loads + embeddings instead of 1-at-a-time) — minor at the typical 2-3 variants, but a real
peak-usage shift neither new test measures; (2) the discriminating test's wall-clock
assertion is environment-timing-sensitive — generous margin, 0/6 observed flakes, not proof
against a loaded CI runner.

## Darwin Results

Skipped. This is a binary concurrency-correctness fix (sequential vs. parallel await), not a
continuous or discrete tunable parameter — same precedent as every structural/binary fix since
2026-11-14.

## SOTA Proof & Witness

Session commit: `9c032d260830b225d9c75e995d664b1a8cdfe625`
Report SHA256: `5db85c563af1e6fff1cebf48f5cb9dc282527a4c421d3e6231ae890ba5c6d914`
Witness stamp: `fd3761c665997387bf8e901f0d0cd34bcf6c0875d6d0ae79fff061d9270b40bb`
Evaluation receipt: `v3/@claude-flow/memory` vitest run, 19/19 new/changed tests pass,
517/529 full-suite (12 pre-existing environmental failures, byte-identical baseline vs.
candidate outside the 1 discriminating test).
Flywheel evidence identity: none (no local `.claude-flow/flywheel/` store in this checkout —
evidence retained via this gist + the linked issue/PR, same as many recent nights).
Darwin lineage identity: none (Darwin skipped, see above).

## Recommended Next Steps

1. **Review and merge** the `smartSearch` fan-out parallelization (`smart-retrieval.ts`,
   ~5 lines, 1 file) — small, independently reproduced, zero behavior change to fused output.
2. **Promote the Darwin-tuned `CacheManager` eviction-weight default** (`frequencyWeight:
   0.85`, `evictionScanWindow: 32`) measured better than pure-LRU on 2026-11-18
   (`.harness/darwin-lineage-2026-11-18.json`, fitness 0.825→0.8512) but never shipped as the
   default — a near-zero-risk, already-benchmarked one-line change; needs only a quick
   corpus-fairness spot-check (run one deliberately weak candidate through the same corpus)
   before promotion, since that corpus was authored the same night it was used to grade.
3. **Prioritize a near-future hive-mind/swarm-DEEP night** on `ByzantineConsensus.handleCommit()`
   (`v3/@claude-flow/swarm/src/consensus/byzantine.ts:420-450`) — found tonight's SCAN pass:
   it dedupes commit messages by `senderId` and counts them toward quorum with zero check that
   `senderId` is a registered node, on the method that actually flips a proposal to `accepted`
   (more severe than the already-open #5190 `handlePrepare` gap, same root cause, independent
   finding). Sequence with #5190 and #5396, both still open/stale.

**Other disclosed findings (not implemented tonight):**
- **Security SCAN**: `browser_act`'s loopback LLM proxy (`browser-intent-tools.ts`) has no
  auth on the loopback hop itself — any script running on a browsed (possibly untrusted) page
  can discover the proxy URL and relay its own requests through it, billed to the operator's
  real provider key. Severity 4/5, a real design gap distinct from the already-fixed
  `MCP_TOOL_CAPABILITY` gating (which only controls who may invoke the tool, not what the
  browsed page's own content can do to the running proxy). Strong candidate for a near-future
  security-DEEP night. Also: `@claude-flow/browser`'s postinstall runs an unpinned
  `npm install -g agent-browser@^0.43.0` automatically — severity 2/5, a second, distinct
  supply-chain float alongside the already-disclosed `npx metaharness`/`npx ruvector harness`
  no-pin finding.
- **Performance (deferred)**: `ModelRouter.recordDecision()` (`v3/@claude-flow/cli/src/
  ruvector/model-router.ts`) does a synchronous, blocking full-state `writeFileSync` on every
  single routing decision (`autoSaveInterval: 1` default, intended for one-shot CLI exits but
  also used by long-lived swarm/daemon processes). Real bug, scored second-highest tonight
  (4.15) but deferred for a future night since a correct fix must preserve the one-shot CLI
  persistence guarantee, not just mechanically debounce the write.
- **Performance (deferred)**: `ReasoningBank.detectContradictions()`/`mergePatterns()`
  (`reasoning-bank.ts:1224-1311`) have the identical O(n²) all-pairs cosine-similarity shape
  already fixed for `deduplicateMemories()` on an unmerged branch (PR #5404, HNSW-candidate
  routing) — confirmed still O(n²) on `main` tonight since #5404 hasn't landed. Fair game for
  a future intelligence/performance night once #5404 merges (same transform, same file).
- **hive-mind SCAN**: PRs #5190 (ByzantineConsensus sender-validation), #5396 (GossipConsensus
  vote-identity), and #5446 (ByzantineConsensus view-change timer) all independently confirmed
  still open/draft tonight via `gh api`.
- **Vector-search SCAN**: Ruflo's HNSW filtered search (`hnsw-index.ts`'s `searchWithFilters`)
  still handles unknown filter selectivity reactively (escalating over-fetch retry) rather
  than proactively like Qdrant/LanceDB/Vespa (estimate cardinality before the first
  traversal) — the 2026-12-07 gist's own deferred "Proposal 2" (per-filter selectivity
  estimate) remains open and unaddressed; a concrete future candidate.
