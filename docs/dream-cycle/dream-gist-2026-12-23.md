# Memory SOTA Report — 2026-12-23

**TL;DR**: Ruflo's `@claude-flow/memory` already ships PageRank graph retrieval, MMR diversification, RRF hybrid fusion, and hot/warm/cold tiering simultaneously — a combination no reviewed 2026 competitor matches. Tonight's research found two real, previously-undiscovered retention bugs in `TieredMemoryStore` (one in `store()`, one disclosed-but-unfixed since 2026-11-23 in `hydrate()`) and fixed both with a 10-line patch. Deferred for a future night: a PageRank self-loop bug in `pagerank.ts` (independently found by two research paths, score 4.60) and an `entity-tagger.ts` URL/path double-counting bug (score 4.25) — both strong, smaller-scope candidates.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| HippoRAG-derived Personalized-PageRank retrieval is the active research line for graph memory (GAAMA, MemORAI, ACGM/SIGIR'26) | arXiv:2603.27910 (rev. Nov 2026) | B |
| Self-loops are conventionally stripped before PageRank — they confer spurious, query-irrelevant mass | US Patent 7,089,252 + independent lecture-note/library-bug corroboration | B |
| Zep/Graphiti's bi-temporal (event-time × ingestion-time) model is the one dimension where a named competitor publicly out-benchmarks Ruflo's single-timeline validity window | arXiv:2501.13956 (vendor benchmark, not independently reproduced) | B |
| Weaviate (v1.26+) and Milvus (2.6+) both ship explicit hot/warm/cold tiering; LangGraph and AutoGen deliberately push memory architecture to the app layer rather than solve it in-framework | docs.weaviate.io, milvus.io/blog (2026), devblogs.microsoft.com (Sep 2026) | A/B |
| LanceDB's hybrid search now defaults to RRF (replacing a linear 0.7/0.3 blend) | docs.lancedb.com (2026) | A |

## Ruflo Current Capability

`v3/@claude-flow/memory/src/` ships, in-tree and tested: `pagerank.ts` (real power-iteration PageRank, optional `@ruvnet/sublinear-core` backend), `memory-graph.ts` (PageRank + label-propagation community detection + graph-blended ranking), `smart-retrieval.ts` (MMR diversification), `hybrid-backend.ts` (weighted-RRF dense+sparse fusion), `tiered-memory.ts`/`tiered-memory-inventory.ts` (hot/warm/cold tiers with Zep/Graphiti-style validity windows and supersede-not-delete). This is an unusually complete feature set on paper.

## Competitor Comparison

| System | Graph/PageRank retrieval | Tiered hot/warm/cold | Bi-temporal / contradiction-aware | MMR / RRF fusion |
|---|---|---|---|---|
| **Ruflo** | Present (in-repo) | Present (in-repo) | Partial — single-timeline validity + supersede-not-delete, not true bi-temporal | Present, both |
| **Mem0** | Partial — entity-match graph memory, not PPR-weighted (B, arXiv:2603.27910) | Absent, no disclosed tiering (C) | Partial — "temporal reasoning" layer, update/delete not invalidate-preserve (B) | Unclear, undisclosed (C) |
| **LangGraph** | Absent by design — store is backend-agnostic (A, official docs) | Absent (B) | Absent in-framework, pushed to app layer (B) | Backend-dependent, not native (B) |
| **AutoGen (Microsoft)** | Absent | Absent | Absent — deliberate: investment moved to Microsoft Agent Framework's `FoundryMemoryProvider` (B, Sep 2026) | Absent |
| **Weaviate** | Absent (no graph-RAG) | Present — explicit RAM/disk/S3 tenant lifecycle since v1.26 (A) | Not found | Not confirmed |
| **Milvus** | Absent | Present — tiered storage since 2.6, LRU hot/cold (A for mechanism, C for vendor cost numbers) | Not found | Not found |

Why LangGraph/AutoGen/OpenAI rows skew "Absent": this is a deliberate platform-boundary choice, not an unsolved problem — each explicitly pushes memory architecture to the app layer or a successor product, confirmed by their own docs/migration guides rather than inferred from silence alone.

## Hypothesis

Given a `TieredMemoryStore` tier at `MAX_PER_TIER` (5000) capacity, when (a) `store()`'s eviction guard is restricted to calls that introduce a genuinely new key, and (b) `hydrate()`'s per-tier admission keeps the newest `MAX_PER_TIER` rows instead of the first-encountered (oldest) ones, then same-key overwrite traffic at capacity should no longer evict unrelated live entries, and a restart should rehydrate with the newest data — subject to: 0 regressions in the existing suite, no change to `supersede()`'s archive semantics, and the new discriminating tests must fail on the unfixed baseline and pass on the candidate.

## Benchmarks / Evaluation

Real evaluator: `vitest run` against `v3/@claude-flow/memory`. New corpus: 5 discriminating tests in `tiered-memory-capacity-retention.test.ts`.

- **Baseline** (isolated via `git stash` on just `tiered-memory.ts`): 1/4 original tests pass, 3/4 fail exactly as predicted — a pure overwrite at capacity shrinks the tier from 5000→4999 and silently evicts an unrelated entry (`k0`); a simulated 5005-row restart rehydrates with the oldest rows, not the newest.
- **Round-1 candidate had a real bug, caught by an independent adversarial critic** (see below): the `hydrate()` fix added eviction-on-capacity but omitted the `!map.has(entry.key)` guard that `store()`'s fix had, so a duplicate-key row (e.g. a stale row left by a failed `unpersist()`, which the code's own comment acknowledges as possible) still evicted an unrelated live entry (empirically: tier size 4999, not 5000). Fixed in round 2 by mirroring `store()`'s exact guard; a 5th discriminating test reproduces the critic's repro, confirmed failing on the half-fixed state and passing on the final candidate.
- **Final candidate**: 5/5 new tests pass. Full suite: 763 tests, 762 passed, 1 failed — the 1 failure is the same pre-existing environmental chmod-as-root failure in `auto-memory-bridge.test.ts` documented on prior nights (reproduces identically on an isolated baseline rerun). **0 regressions attributable to this candidate.**
- `tsc --noEmit`: 0 errors throughout.
- Reward-hack check (`mcp-scan.mjs --fail-on high`): 0 high findings, unrelated medium/low findings unchanged.
- Independent adversarial critic: fresh-context agent given only the diff, instructed to find a flaw rather than confirm one. Re-ran the tests itself, traced boundary cases and the self-supersede interaction by hand (confirmed fine), and found the duplicate-key-row gap above by constructing and running its own repro rather than trusting this description. Verdict after the round-2 fix: CONFIRMED.

## Darwin Results

Skipped. Both fixes are binary correctness guards (an eviction-trigger condition, a rolling-window admission policy) with no continuous/discrete tunable parameter in scope — same precedent as every prior structural/binary-guard fix this cycle.

## SOTA Proof & Witness

Production reachability confirmed: `TieredMemoryStore` backs every `agentdb_hierarchical-store`/`-recall` MCP call via `controller-registry.ts`'s `createTieredMemoryStub()`/`tieredMemoryFallback()` whenever agentdb's native `HierarchicalMemory` is unavailable (#2887) — this is the live, default path, not a dead branch. Evaluated: accepted (post-critique, round 2). Receipt: `.harness/bench-tiered-memory-capacity-retention-2026-12-23.json`. See the issue's Witness section for the full stamp and verifier procedure.

## Recommended Next Steps

1. **Pick up the PageRank self-loop fix next** (`pagerank.ts::sanitize()` + `memory-graph.ts::addEdge()`, score 4.60) — a 1-2 line, additive-only fix where the function's own docstring already promises the behavior the code doesn't implement; confirmed untested by `pagerank.test.ts`'s own self-loop-filtering test generator.
2. **Then `entity-tagger.ts`'s URL/path double-counting** (score 4.25) — reproduced directly: a single URL currently emits up to 3 near-duplicate "entities" into the hybrid-search RRF fusion arm, diluting it with noise rows.
3. **Close Ruflo's one real competitive gap**: add a second (ingestion-time) timeline to `tiered-memory.ts`'s existing validity-window/supersession model to match Zep/Graphiti's bi-temporal story — the single dimension where a named, benchmarked competitor is ahead. This is a real design decision (not a one-night fix); worth a dedicated future night with its own hypothesis.
