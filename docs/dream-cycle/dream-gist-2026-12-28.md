# Memory SOTA Report — 2026-12-28

TL;DR: `pagerank.ts`'s `sanitize()` is documented ("Drop self-references, out-of-range endpoints...") but never actually dropped self-loop edges (`s === t`), and `memory-graph.ts`'s `buildFromBackend()` reference-edge loop lacked the self-id guard its sibling `addSimilarityEdges()` loop already has — so an entry whose `references` array contains its own id creates a live self-loop that inflates its PageRank score by recirculating its own mass. Independently found by two research paths tonight (code review + deep research) and matches the #1 priority item the 2026-12-23 session's gist already flagged (score 4.60, independently corroborated). Fixed both the authoritative filter (`sanitize()`) and the one confirmed live producer path, with regression tests. Given STEP 1.1's trigger — 16 consecutive dream-cycle PRs (2026-12-12 through 2026-12-27) sitting open/unmerged, 0 merged, 2 now stale (>14 days, no follow-up) — this is deliberately the smallest, most reviewable candidate surfaced tonight over 4 other viable memory-surface findings.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Zep/Graphiti bi-temporal (event-time × ingestion-time) KG memory; 94.8% DMR vs MemGPT 93.4%, -90% latency claimed | arXiv:2501.13956 | B |
| ReasoningBank: LLM-as-judge verdict memory distilling both success *and* failure trajectories, +8.3pp WebArena, ICLR 2026 poster | arXiv:2509.25140 | A |
| MEMTIER / TierMem: tiered hot/warm/cold memory assumes *active* access-triggered promotion/demotion, not a static label | arXiv:2605.03675, arXiv:2602.17913 | B |
| Filtered/quantized ANN: no universal winner across 11 methods (SIGIR 2026); IVF beats HNSW at low selectivity (UC Merced, Feb 2026) | arXiv:2602.11443 + SIGIR'26 benchmark | A/B |
| Weaviate's **Engram** (GA June 2026, the one managed graph+vector "agent memory" product reviewed) is being **sunset Dec 31, 2026** — a live data point that memory-as-a-separate-service is harder than memory embedded in the orchestration layer | weaviate.io/engram docs | B |

## Ruflo Current Capability

`@claude-flow/memory` already combines vector search + PageRank graph centrality (`pagerank.ts`) + MMR re-ranking + RRF hybrid fusion + SONA/EWC++ adaptation + explicit hot/warm/cold tiering (`tiered-memory.ts`) — the only system reviewed tonight covering all six dimensions in one in-process layer (see Competitor Comparison). Two real, verified-by-reading-the-code gaps found and *not* fixed tonight (reviewability over scope):
- `tiered-memory.ts` has genuine bi-temporal fields (`validFrom`/`validUntil`/`supersedes`) but **no point-in-time query** (`recall()` only exposes `includeExpired: boolean`; zero hits for `asOf`/`pointInTime` anywhere in the file) — the actual use case bi-temporal modeling exists for is unreachable via the public API.
- `tier` is a static string tag set at write time; `tiered-memory.ts:30`'s own constraint (never expose both `getStats` and `promote`, the bridge's duck-type signal for real agentdb `HierarchicalMemory`) means there is **no access-triggered promotion/demotion at all** — any fix must respect that naming constraint, making it a design spike, not a one-night patch.

Also disclosed, not fixed: `cache-manager.ts:428` cites `arXiv:2603.10032` to justify its `frequencyWeight` eviction blend — this paper could not be located by either this session or tonight's deep researcher; nearby March-2026 IDs are unrelated. Likely fabricated or mistyped citation underpinning already-shipped (2026-11-18) logic. Flagged for correction, not re-litigated tonight.

## Competitor Comparison

| System | Vector/semantic memory | Trajectory/experience memory | MMR diversification | Graph retrieval (PageRank/KG) | Continual-learning at memory layer | Tiered hot/warm/cold |
|---|---|---|---|---|---|---|
| LangGraph/LangChain | Yes — `BaseStore` semantic search [B] | Checkpointer = thread history, not reward-scored [B] | Yes, `search_type="mmr"` [B] | None in core Store; graph work lives only in separate integrations — layer mismatch, not a gap [C] | None — memory is retrieved text to a frozen model [C] | None explicit [C] |
| Microsoft Agent Framework | Inconsistent across language bindings; framework still consolidating post AutoGen+SK merger [C] | Implicit context compaction only [C] | Not found | Not found | Not found | Not found — genuine immaturity, docs admit cross-language inconsistency |
| CrewAI | Yes, unified `Memory` class, default LanceDB [B] | Short-term task memory only [B] | Not found — likely unaddressed [C] | None native; only via optional Mem0 integration [B] | None [C] | None explicit [C] |
| OpenAI Agents SDK | Sessions = raw SQLite history + separate `FileSearchTool` [B/C] | Sessions persist history, not reward-scored [B] | Pushed to 3rd-party vector stores, not in SDK [C] | None — explicitly defers KG work to partners (Zep/cognee) [B] | None | Implicit only [C] |
| Mem0 | Yes, core vector fact-extraction/dedup, LOCOMO benchmark [A] | Limited — conversational facts, not RL trajectories [C] | Not found [C] | Yes (Mem0g), +2% LOCOMO per its own paper [A], but an independent Jan-2026 benchmark found the gain vs. Graphiti not statistically significant [B] | None — explicitly frozen-LLM text memory [B] | None explicit [C] |

Rows reading "None"/"Not found" are explained, not blank: continual weight-level adaptation *at the memory layer* is absent industry-wide because every competitor here treats memory as retrieved text re-fed to a frozen foundation model — there is nothing for an EWC-style mechanism to protect in that architecture. This is a structural/layer-choice gap, not an oversight. Ruflo's SONA/MoE combination is one of the few agent systems with an actual parametric, continually-adapted memory component, making this a genuine differentiator rather than catch-up work. Ruflo's one real remaining gap, independently re-confirmed tonight by reading `tiered-memory.ts` directly: Zep/Graphiti's two-timeline (event-time × ingestion-time) model vs. Ruflo's single-timeline validity window — same conclusion the 2026-12-23 session reached, now confirmed by a second, independent pass.

## Hypothesis

Given a memory graph whose edges are seeded from an entry whose `references` array contains its own id (self-loop, reachable via `MemoryGraph.buildFromBackend()`), when `pagerank.ts`'s `sanitize()` drops self-loop edges (matching its own pre-existing documented contract) and `memory-graph.ts`'s reference-edge loop gains the same self-id guard its similarity-edge loop already has, then the affected node's steady-state PageRank score should match what an otherwise-identical node with no self-loop would get, subject to: zero behavior change for graphs/entries with no self-loops; existing PageRank/MemoryGraph test suites stay green; no change to iteration count, delta, or convergence for non-self-loop graphs.

**Result: evaluated, ACCEPT (post-critique).**

## Benchmarks / Evaluation

Real evaluator: `vitest run` inside `v3/@claude-flow/memory` (v4.1.8, pnpm workspace installed fresh this session), plus `tsc --noEmit`.

- Baseline (`git stash` on `pagerank.ts`+`memory-graph.ts` only, new tests kept): **5/5 new test cases fail**, exactly as predicted (2 self-loop tests × 2 backends [in-tree + mocked sublinear-core] + 1 MemoryGraph test).
- Candidate: **15/15 pass** in `pagerank.test.ts`; full `@claude-flow/memory` suite **762/763** (757 pre-existing + 5 new, 0 regressions) — the 1 failure is the same pre-existing environmental flake (`auto-memory-bridge.test.ts`, chmod-as-root quirk) documented by prior nights (2026-12-13 ledger note) and confirmed present on baseline too. `tsc --noEmit` clean both ways.
- Checked for other call sites of the changed functions: `auto-memory-bridge.ts:504` and `controller-registry.ts:918` both call `buildFromBackend` with no self-loop-dependent logic; both pass under the full-suite run above.
- Independent adversarial critique (fresh-context subagent, own `git stash`/pop reproduction, own grep of every `@claude-flow/*` package for `.references`-writing code): **CONFIRMED-WITH-CAVEATS** — bug real, fix correct and appropriately scoped (confirmed only 2 production `addEdge()` call sites exist, both now guarded); independently reproduced the exact baseline failure numbers (e.g. 0.1159 self-loop score inflation vs. 1e-9 tolerance) and the 762/763 full-suite result, including diagnosing the pre-existing failure's root cause itself (sandbox runs as uid 0, so the test's chmod-0o444-for-permission-error trick doesn't work against root — confirmed unrelated to this diff). One non-blocking caveat: self-loop reachability via `MemoryEntry.references` is "live but currently latent" — no in-tree code today ever writes an entry's own id into its own `references` array, so that specific path would need an external caller or a future backlink feature to trigger. The direct `MemoryGraph.addEdge(id, id, ...)` path, by contrast, is unambiguously reachable from any caller right now, with no prior guard at all.

## Darwin Results

**Skipped — no tunable parameter.** This is a strict boolean correctness fix (drop self-loops, always), not a parameter with a value to sweep, same precedent as 2026-12-06 ("Darwin skipped — binary detection mechanism, no tunable parameter").

## SOTA Proof & Witness

See Witness section below.

## Recommended Next Steps

1. **Add `recall(query, topK, { asOf: timestamp })` to `tiered-memory.ts`** — the bi-temporal fields (`validFrom`/`validUntil`) already exist but have no point-in-time query exposed; this is the literal use case Zep/Graphiti bi-temporality exists for and Ruflo's one confirmed remaining competitive gap. Medium risk: this file's known failure mode is exact-boundary (`validFrom`/`validUntil`) off-by-one bugs — budget for inclusive/exclusive boundary tests.
2. **Verify or correct the `arXiv:2603.10032` citation in `cache-manager.ts:428`** — could not be located by two independent research passes tonight; either find the correct citation or rewrite the comment as an unvalidated engineering heuristic, with a regression benchmark proving the `frequencyWeight` blend helps under skew.
3. **`entity-tagger.ts`'s URL/file-path regexes double-count substrings of the same URL** (independently verified tonight: the file-path pattern matches inside an already-matched URL span, e.g. `example.com/foo/bar.ts` inside `https://example.com/foo/bar.ts`) — inflates `entities.length`, which shrinks `controller-registry.ts:1011-1014`'s per-entity `fanOutK` for every entity in a query containing a URL, not just the duplicate. Clean, scoped, one-file candidate for a near-future memory night.

## Witness

- Session commit: `497369ce8b090225285708bc6aaa2e2f89926465`
- Report SHA256: `c0c457e1bd74a538dcbe724920ce3c987c66fb8e10a7d14881cfd195a3c86784` (of this file prior to this Witness section's hash values being filled in; see verifier procedure)
- Witness stamp: `47445c3accb236e8c92a4150ccc02861371571cc71b37ff3de2584dfc26b9e34`
- Evaluation receipt identity: `v3/@claude-flow/memory/src/pagerank.test.ts` (5/5 fail baseline, 15/15 pass candidate, full suite 762/763, 0 regressions).
- Flywheel evidence identity: this gist + tonight's issue/PR body + independent adversarial critique.
- Darwin lineage identity: none — skipped, no tunable parameter (see Darwin Results).

Verifier procedure: fetch this file at the commit it was added in, compute its SHA256, concatenate with the session commit above, compute SHA256 again — the result must equal the witness stamp.
