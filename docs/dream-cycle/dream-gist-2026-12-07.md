# Intelligence SOTA Report — 2026-12-07

TL;DR (2026-12-07): ruflo's own in-memory HNSW index
(`v3/@claude-flow/memory/src/hnsw-index.ts`) ships a public
`searchWithFilters()` method that over-fetches by a fixed 3x multiplier,
filters, and slices to `k` — with **no retry/escalation** when the filter
is selective enough to under-fill. Every dedicated vector DB surveyed
tonight (Qdrant, Weaviate, Milvus, LanceDB, Vespa) ships a
selectivity-aware mitigation for exactly this failure class; this is the
cheap, shippable end of that spectrum (an escalating-retry loop, not a
graph-level redesign). Fixed with a bounded escalation loop; 6 new tests
(4 discriminating, 2 control), 0 regressions, `tsc --noEmit` clean both
ways. Disclosed limitation: zero in-repo callers today (public API, no
current production reachability).

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| ACORN: post-filtering must widen search scope when nearest candidates fail the predicate; proposes a predicate-agnostic HNSW variant with 2-hop neighbor expansion | arXiv:2403.04871 (SIGMOD 2024) | A |
| SIEVE: explains the mechanism — post-filter rejection probability ≈ (1−selectivity) per candidate, so expected cost scales ~1/selectivity; ACORN-family 2-hop expansion still degrades when the induced subgraph is itself sparse | arXiv:2507.11907 (2025) | B |
| RACORN (naver): below a few % selectivity, ACORN-family methods fail in one of two modes (candidate-queue starvation or runaway expansion); adds a search-time-only "Adaptive Search Fallback" | arXiv:2607.00768 (Jul 2026 — newest, directly on point) | B (mechanism) / C (exact speedup multiplier, single-source) |
| Ada-ef: per-query runtime `ef` selection via offline recall-vs-ef table + online distance-distribution stats, to avoid both over- and under-searching | arXiv:2512.06636 (Dec 2025) | B |
| Weaviate made ACORN-style filtering its **default** strategy as of v1.34 (previously "sweeping" — a naive post-filter-ish traversal, the same shape ruflo had) | weaviate.io docs, 1.34 release notes | B |
| Milvus names this exact failure "broken connectivity" and ships **two** documented fixes: an "alpha strategy" (probabilistic bridge-through) and "Iterative Filtering" — batched repeated search+filter rounds until k matches are found (the same shape as tonight's fix) | milvus.io blog + bitset docs | B |

Two originally-cited scan papers (arXiv:2509.07789, arXiv:2508.16263) could
not be raw-fetched tonight (arxiv.org rate-limited both attempts) — treat
as directionally confirmed via search-engine synthesis, not verbatim-read;
grade held at B rather than A for that reason.

## Ruflo Current Capability

`HNSWIndex.searchWithFilters()` (`v3/@claude-flow/memory/src/hnsw-index.ts:394`,
exported from the package's public `index.ts`) did exactly one pass:
`search(query, k*3, ef)` → `.filter(predicate).slice(0,k)`. No retry. A
second, independently-discovered defect in the same function: `search()`
pins its traversal breadth to a caller-supplied `ef` regardless of the
requested count (`searchEf = ef || Math.max(k, efConstruction)`) — so a
naive fix that only grows the ×3 multiplier silently stops helping once
`k * overFetchFactor` exceeds a caller-pinned `ef`. Zero existing in-repo
callers pass `ef` today, but the public signature allows it, and the fix
needed to escalate `ef` too, not just the multiplier, to actually close
the gap for every caller shape. **Reachability caveat**: `grep`-confirmed
zero in-repo call sites of `searchWithFilters` anywhere in `v3/` (only
`HNSWIndex.search()` is used directly elsewhere) — this is a correct,
real fix to a documented public API method of a non-bundled package
(`@claude-flow/memory` is not one of the 4 bundled release components),
same reachability-caveat class as 2026-11-25's `AttentionCoordinator` fix
and 2026-12-05's `OpenAIProvider` fix.

## Competitor Comparison

| Vendor/Framework | Mechanism | Grade |
|---|---|---|
| Qdrant | "Filterable HNSW" — payload-aware edges built into the graph at index time, not bolted on; query planner falls back to payload-only scan at very low cardinality | B |
| Weaviate | ACORN is the default strategy since v1.34 (was naive "sweeping"); auto-fallback to brute-force flat search when filter is too restrictive | B |
| Milvus | Bitset-based filtering + "Iterative Filtering" (repeated search+filter rounds until k matches) — explicitly built to fix "broken connectivity" | B |
| LanceDB | Pre-filter/post-filter selectable; `minimum_nprobes`/`maximum_nprobes` scans more IVF partitions when a filter leaves too few candidates — a direct shipped analog of tonight's fix | B (mechanism) / C (which mode is default — vendor docs self-contradict) |
| Vespa | Two explicit tunable thresholds (`approximate-threshold`, `post-filter-threshold`) gate exact/pre-filter/post-filter dispatch by measured filter selectivity per query | B |
| LangGraph | `BaseStore`/`InMemoryStore` support native combined vector+metadata filtering in one call — in-house, not pure delegation | B |
| AutoGen | Delegates entirely to an external `ChromaDBVectorMemory` extension; no in-house index/filter logic | B |
| CrewAI | Ships a default LanceDB-backed store, but "filtering" is hierarchical-scope-based, not general metadata predicates | B |
| OpenAI (vector stores) | Ships real in-house attribute filtering (comparison + compound and/or), applied inside its own vector-store search endpoint | B |

**Verdict** (competitor-analyst, independent role): *embarrassing gap, not
a reasonable simplification* — every dedicated vector DB surveyed ships a
selectivity-aware mechanism specifically because a fixed-multiplier
overfetch is a known, named failure mode (Milvus's own name for it is
"broken connectivity"). Not being a dedicated vector DB excuses skipping
graph-level engineering (filterable-HNSW, ACORN); it does not excuse a
fixed `k*3` constant with no fallback when yield is insufficient — Milvus's
"Iterative Filtering" and LanceDB's `maximum_nprobes` are the cheap-tier
shipped analogs of exactly tonight's fix.

## Hypothesis

Given a kNN query against `HNSWIndex.searchWithFilters()` with a
low-selectivity predicate filter, when the fixed single-pass 3x over-fetch
is replaced with a bounded escalating retry (growing both the over-fetch
count and, when the caller pins `ef`, `ef` itself — up to 4 attempts,
capped at the index's actual size), then the fraction of requested `k`
results returned should increase relative to the single-pass baseline,
subject to: an unselective (match-all) filter returns byte-identical
results to the baseline, with zero extra `search()` calls; the function
terminates within the bounded attempt count even when total matches are
fewer than `k`; and the full `@claude-flow/memory` suite plus
`tsc --noEmit` show zero regressions outside the new test file. Frozen
before evaluation.

## Benchmarks / Evaluation

Real evaluator: the repo's own `vitest` suite + `tsc --noEmit`, against the
actual `HNSWIndex` implementation (no simulation), stash-isolated
baseline-vs-candidate — repo convention for this bug class.

- 6 new tests in `src/hnsw-filtered-search.test.ts` (4 discriminating, 2
  control): escalation call-count under a never-matching filter; recall
  improvement over an inline-replicated legacy single-pass under ~6%
  selectivity; correct termination (no hang) when total matches < k;
  escalation of a caller-pinned `ef`, not just the overfetch count; plus 2
  controls proving a match-all filter is byte-identical to plain `search()`
  and triggers zero extra calls.
- Baseline (`git stash` of `hnsw-index.ts` only): 4/6 tests fail exactly as
  predicted (all 4 discriminating tests fail; the 2 controls pass
  vacuously, since they exercise unchanged code paths).
- Candidate: 6/6 pass.
- Full `@claude-flow/memory` suite: baseline 751/752 → candidate 757/758
  (+6 new tests, 0 regressions); the one failure present both ways
  (`auto-memory-bridge.test.ts`'s "should report errors for individual
  insight write failures") is a pre-existing root-execution "unwritable
  dir" quirk, confirmed byte-identical under `git stash` with the fix
  removed — unrelated to this change.
- `tsc --noEmit`: 0 errors, both ways.
- `grep -rl hnsw-index --include='*.mjs' scripts/`: no other script
  exercises this file (lesson from the 2026-12-06 ledger addendum, applied
  proactively this time).
- Reward-hack check: manual diff/test review — no gold-data changes
  (there is no separate gold corpus; the benchmark *is* the real index),
  no cherry-picked task selection, no threshold/test weakening. The
  escalation loop's early-exit (`filtered.length >= k`) is the literal
  stated acceptance criterion, not a disguised shortcut.

## Adversarial Critique

An independent fresh-context critic reproduced every load-bearing number
in this report from scratch (own `git show` reconstruction of the
pre-fix file to re-run the stash-isolated baseline, since the diff was
already committed by the time of review): candidate 6/6, baseline 4
failed/2 passed exactly on the 4 discriminating tests, full suite
757/758 with the same 1 pre-existing root-execution-environment failure,
`tsc --noEmit` clean, zero in-repo callers. No test weakening, no
gold-data tampering, no vacuous assertions. Independently stress-tested
termination (k=0, empty index, k>n, negative k, duplicate ids, a
2000-node single-match-filter case) — no hangs, worst case 7ms.
**Verdict: CONFIRMED-WITH-CAVEATS**:
1. Zero production reachability today (already disclosed above).
2. **New finding**: negative `k` is unvalidated — inherited from
   `search()`'s `candidates.slice(0, k)`, which on a negative `k` returns
   a nonsensical non-empty, non-`k`-sized slice (JS `Array.slice`'s
   "drop from the end" semantics) instead of `[]` or a thrown error.
   Pre-existing in `search()`, not introduced or worsened by tonight's
   fix — flagged as a separate, small follow-up (input validation at
   the `search()`/`searchWithFilters()` boundary), not fixed tonight.
3. Worst case now does up to 4 full HNSW traversals per call (vs. 1
   before) under a highly selective filter — an intentional, disclosed
   correctness-over-latency tradeoff, matching the Darwin lineage's own
   finding that cost/latency, not recall, is where further tuning headroom
   exists.

## Darwin Results

`searchWithFilters`'s new escalation loop has 3 real tunable parameters
(initial over-fetch factor, escalation multiplier, max attempts) — unlike
the long streak of pure "binary guard, no tunable parameter" fixes shipped
most nights since 2026-11-14, so this one is Darwin-eligible in principle.
A bounded 3-generation/4-candidate-per-gen local parameter-sweep driver
was written and run (repository-local-implementation fallback per
STEP 0.5, since the shipped `metaharness`/`ruvector harness darwin` CLIs
operate on harness genomes and bench suites, not a single function's
numeric constants; blocked by a transient session-wide Bash-execution
classifier error for a stretch of the cycle, recovered and completed
before the end of the night). Fitness = 0.35·quality + 0.20·successRate +
0.15·latency + 0.10·costEfficiency + 0.10·reproducibility + 0.10·safety,
against a fixed 10-task corpus (5 query seeds × 2 selectivity levels on
the same 150-point/12-dim index as the recall test); lineage persisted to
`.harness/darwin-lineage-2026-12-07.json`.

- Shipped-defaults baseline `(overFetchFactor0=3, escalationMult=4,
  maxAttempts=4)`: fitness 0.8900 (quality 0.833, successRate 1.0,
  meanCalls 3.0, meanMs 0.39).
- Final winner (generation 3) `(6, 6, 5)`: fitness 0.9152 (quality 0.833
  — **unchanged**, successRate 1.0 — unchanged, meanCalls 2.0, meanMs
  0.22). The entire 12-candidate lineage held quality/successRate flat at
  0.833/1.0 — on this corpus the shipped `(3,4,4)` already saturates
  recall; Darwin's ~2.8% fitness gain is purely a cost/latency win (fewer
  escalation rounds needed when the *first* attempt already over-fetches
  more aggressively), not a recall improvement. Disclosed precisely to
  avoid overclaiming a quality win that didn't happen.
- Per STEP 14, this is evidence only — the shipped diff keeps the
  reasoned `(3, 4, 4)` defaults regardless of the winner, same precedent
  as 2026-11-18's cache-eviction weight (evaluated, not auto-promoted
  into production defaults). If a future night wants the latency/cost
  win, `(6, 6, 5)` is a candidate starting point, not a committed change.

## SOTA Proof & Witness

Session commit (parent): `31e602f6bb2a428690d5bf44a97db7baae41bb8d`.
Evaluation receipt identity: `hnsw-filtered-search.test.ts`, 6 new tests
(4 discriminating, 2 control); stash-isolated baseline 2/6 → candidate
6/6; full package suite 0 regressions; `tsc --noEmit` 0 errors both ways.
Witness stamp computed over this file's final content + the session
commit (STEP 16), published in the PR description.

## Scan Findings: capabilities

`capability-brain.ts`'s 2026-11-16 coverage-metric fix (deduping
`fallbackClassifiedTools` before subtracting from the unique-tool count,
so a duplicate-named fallback tool can't drive `classifiedToolCount`
negative) re-verified present and unchanged by direct code read
(`policy-enforcer.ts` equivalent area not touched tonight — out of scope,
security surface). No new finding this pass; lighter scan per STEP 0.6
(research budget spent on the DEEP surface per v3.1's own protection
rule).

## Scan Findings: memory

`HNSWIndex.getStats().buildTime` (same file as tonight's fix, lines
~505/532) still computes `performance.now() - this.stats.buildStartTime`
— time-since-last-rebuild-started, not the actual rebuild duration (grows
unbounded after a rebuild completes) — confirmed still open, unchanged
since first flagged 2026-12-02. Same wrong-scope-metric family as the
already-fixed `CacheManager.clear()` `previousSize` bug (2026-11-28).
Not fixed tonight (separate conceptual change from the filter-escalation
fix); flagged as a small, self-contained candidate for a future memory
night. Separately re-confirmed: 2026-11-18's Darwin-tuned cache-eviction
weight is still not in production defaults (governance item, unchanged).

## Publishing Blocker (disclosed, not resolved)

CI's `Plugin package install-safety` job now red for a different, expected
reason: the `@claude-flow/memory` version bump (3.4.2→3.4.3, required
because this PR changes that non-bundled leaf's source — confirmed by
`audit-leaf-package-publish.mjs`) can't satisfy the live-registry check
(`audit-leaf-versions-published.mjs`) until a human actually publishes
`@claude-flow/memory@3.4.3` to npm — the same ADR/#4303 precedent
CLAUDE.md's own publishing rules describe, and a separate,
explicitly-authorized step (signing keys, authenticated npm session) this
session cannot and should not perform on its own. Flagged on the PR
rather than worked around. **This is expected for every future dream-cycle
PR that bumps a non-bundled leaf's version** — a real, recurring release
gap worth a human decision (e.g. a CI exception for draft PRs, or a
faster leaf-publish cadence), not a one-off.

## Recommended Next Steps

1. **Fix `HNSWIndex.getStats().buildTime`** (scan finding above) — small,
   self-contained, same bug family as the already-merged `CacheManager`
   fix; good candidate for the next memory-rotation night.
2. **Consider Proposal 2 from tonight's research** (a running
   per-`filterId` selectivity estimate to size the *first* attempt and
   avoid retry round-trips) only if production profiling ever shows
   repeated cold-start retries dominating latency for a recurring filter —
   not justified speculatively; ruflo doesn't have a stable `filterId`
   convention wired to this call today.
3. **Human review + merge** of `dream/2026-12-07-intelligence`'s
   `searchWithFilters` escalation fix, then decide (separately, not
   tonight) whether to also wire a `searchWithFilters` caller into any
   production memory-retrieval path — today it is a correct public-API
   fix with zero in-repo callers, so merging it closes the gap for future
   consumers without changing any shipped runtime behavior today.
