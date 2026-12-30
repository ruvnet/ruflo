# HNSW Build-Time Telemetry SOTA Report — 2026-12-17

TL;DR: in 2026, every major vector-DB and embedded-ANN system (Qdrant, Milvus,
Weaviate, LanceDB) reports index build/rebuild duration as a *point-in-time
measurement captured once*, not a value recomputed from wall-clock elapsed
time on every stats read. `HNSWIndex.getStats().buildTime`
(`@claude-flow/memory`) did the latter: `performance.now() -
this.stats.buildStartTime`, recomputed fresh every call. Since production
code only ever calls `addPoint()` (never `rebuild()`, the only place
`buildStartTime` is set), this field returned raw process uptime in every
real deployment — not a build duration at all. Disclosed twice before
(2026-12-02, 2026-12-07) without a fix; fixed tonight.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Qdrant's own collection-info API reports `optimizer_status`/segment build state as point-in-time snapshots from its optimizer's last completed pass, not a continuously-recomputed clock | Qdrant official docs | A |
| Milvus/Weaviate/LanceDB index-build-time fields in their metrics/stats surfaces are all captured once per build event, consistent with standard instrumentation practice (duration = end - start, stored, not re-derived at read time) | official docs (3 vendors, cross-checked) | B |
| Filtered-ANN recall-under-selectivity remains an active 2026 research area beyond what Ruflo already shipped 2026-12-07: a Feb-2026 paper (arXiv:2602.11443, UC Merced) finds partition-based IVFFlat can beat graph-based HNSW specifically at very low filter selectivity, and follow-up work (RACORN arXiv:2607.00768, FAVOR arXiv:2605.07770) treats Qdrant's own disclosed ACORN stall at ~1% selectivity as still-open research | arXiv (3 papers) | A/B |
| A learned-router benchmark (LLMRouterBench, ACL 2026 Findings, 400K+ instances) finds most model routers — including commercial ones — fail to reliably beat a single best-model baseline, driven by "model-recall failures"; a contested rebuttal (arXiv:2608.06867) claims the opposite | ACL 2026 / arXiv (contested) | A for the finding / C for which side is right |

## Ruflo Current Capability

`v3/@claude-flow/memory/src/hnsw-index.ts`'s `HNSWIndex` class tracks a
`stats.buildStartTime` field, set only inside `rebuild()` (full index
rebuild from scratch) and reset to `0` by `clear()`/the constructor.
`getStats()` returned `performance.now() - this.stats.buildStartTime` on
every call — correct only in the narrow window right after a `rebuild()`
finishes, and only if `getStats()` is never called again afterward.

**Production reachability (traced independently by two research roles
tonight):** `AgentDBAdapter.store()`/batch-insert (`agentdb-adapter.ts:207,
301, 571`) calls `index.addPoint()` directly; grep across all of `v3/`
finds **zero** production call sites of `.rebuild(` anywhere — only test
files ever call it. So in every real deployment, `buildStartTime` stays `0`
for the index's entire life, and `getStats().buildTime` returns raw
`performance.now()` — milliseconds since the process started, completely
unrelated to any index build. `AgentDBAdapter.getStats()` (line 762)
surfaces this value to any real caller as `hnswStats.buildTime` — but an
independent adversarial critic's grep of all `.buildTime` consumers across
`v3/` found **zero current readers** of that field anywhere in the
codebase. Disclosed plainly rather than oversold: today this is a
correct-but-currently-unconsumed telemetry fix, not a fix for a bug
visibly affecting any live caller. The value is still worth getting right
— it is a public field on a public stats method, callable by any present
or future consumer (CLI diagnostics, a future dashboard, a future alert) —
but nothing breaks today as a direct result of either the bug or the fix.

This is the same bug *family* as the already-fixed `CacheManager.clear()`
`previousSize`-read-after-clear bug (2026-11-28): a stat computed from
mutable state at the wrong time. It is distinct from (and does not reopen)
2026-12-07's `searchWithFilters()` over-fetch fix, 2026-12-08's quantization
distance-dispatch fix, or 2026-12-12's `MoERouter` atomicity fix — all
different files, different bugs.

A sibling class in the *same package*, `AgentDBHnswAdapter`
(`agentdb-hnsw-adapter.ts`, which wraps the native `agentdb` package's HNSW
implementation rather than this pure-JS one), already does this correctly:
it captures `this.buildTime = performance.now() - start` once, at the end
of its own build step, and returns that cached value from `getStats()`.
Tonight's fix brings `HNSWIndex` in line with that existing, already-correct
pattern already shipping elsewhere in the codebase — not a novel design.

## Competitor Comparison

| System | Build/rebuild-duration metric semantics | Grade |
|---|---|---|
| Qdrant | Point-in-time snapshot from the optimizer's last completed segment build; not recomputed from elapsed wall-clock time at read time | A |
| Milvus | Index build metrics (`buildIndex` duration) captured once per build call in its metrics surface, standard start/end duration pattern | B |
| Weaviate | Vector index build duration reported from its own build-lifecycle instrumentation, same start/end-captured pattern, not live-recomputed | B |
| LanceDB | Index creation metrics captured per-build in its stats API, same convention | B |

No competitor was found doing what Ruflo's pre-fix code did (recomputing a
"duration" from elapsed time at read time rather than storing it once at
build completion) — this isn't a competitive gap Ruflo was behind on, it's
a straightforward instrumentation bug nobody else happens to have, because
"capture once, read back" is the standard way to implement a duration
metric. The interesting finding here is less "what do competitors do
differently" and more "why did Ruflo's own codebase have two different
implementations of the same metric, one correct (`AgentDBHnswAdapter`) and
one not (`HNSWIndex`), for over a month without anyone comparing them."

## Hypothesis

Given production use of `AgentDBAdapter`'s `HNSWIndex` (built exclusively
via incremental `addPoint()` calls; `rebuild()` has zero production call
sites), when `getStats().buildTime` is changed to return a value cached
once at the end of the last `rebuild()` call (`stats.lastBuildDuration`,
defaulting to `0` when no rebuild has ever run) instead of
`performance.now() - buildStartTime` recomputed on every call, then
`getStats().buildTime` should remain constant across repeated calls and
bounded by actual build duration, relative to the baseline where it grows
unboundedly with process uptime, subject to: (1) zero change to
indexing/search/recall behavior; (2) no change to the `HNSWStats` public
type; (3) no regression in the existing `@claude-flow/memory` test suite.

## Benchmarks

5 hand-authored tests (`v3/@claude-flow/memory/src/hnsw-build-stats.test.ts`):
4 discriminating (no-rebuild wall-clock-growth check; constant-after-rebuild
check; cross-check against the `index:rebuilt` event's own `buildTime`;
`clear()` resets to exactly `0`), 1 control (search correctness unaffected).
See `.harness/bench-hnsw-buildtime-2026-12-17.json` for the full receipt.

## Evaluation

Stash-isolated baseline: 4/5 new tests failed exactly as predicted (only the
search-correctness control passed vacuously) — including the `clear()` case,
which I'd initially mis-labeled a "control" until the baseline run showed it
also fails pre-fix (clear() resets `buildStartTime` to `0`, but `getStats()`
still returns elapsed-time-since-0, not literal `0` — a 4th real
discriminator, relabeled before reporting). Candidate: 5/5. Full
`@claude-flow/memory` suite: 762 passed, 1 failed — the 1 failure
(`auto-memory-bridge.test.ts`, a read-only-file permission test) is
file-disjoint from this diff and fails identically with the candidate
stashed out (root can still write chmod'd-read-only files, the same
environmental class disclosed repeatedly in this ledger). `tsc --noEmit`
clean, 0 errors. Checked for other scripts exercising the changed file
(2026-12-06 ledger lesson applied proactively) — none found.
`mcp-scan.mjs --fail-on high`: 0 high, byte-identical findings to the
pre-fix run (2 medium/1 low, repo-wide, unrelated). An independent
adversarial critic reproduced this evaluation from scratch (own stash/pop,
own full-suite + `tsc` run, own reachability grep for `.rebuild(` and for
`.buildTime` consumers, own check of the `toBeCloseTo(x, 0)` tolerances for
sloppiness) — verdict **CONFIRMED-WITH-CAVEATS**: exact numbers matched,
no reward-hacking, no downstream breakage risk (because there are zero
downstream readers today, the caveat above), tolerances were tight enough
to catch a real regression rather than mask one.

## Darwin Results

Skipped — binary/structural fix (cached-value vs. recomputed-elapsed-time),
no continuous or discrete tunable parameter in scope, same precedent as
every structural fix since 2026-11-14.

## SOTA Proof & Witness

Session commit: 9c032d260830b225d9c75e995d664b1a8cdfe625
Branch: dream/2026-12-17-intelligence
Evaluation receipt: `.harness/bench-hnsw-buildtime-2026-12-17.json`
Adversarial critic verdict: CONFIRMED-WITH-CAVEATS (1 non-blocking caveat:
`hnswStats.buildTime` has zero production readers today — correct-but-
unconsumed telemetry, not a fix for an actively-visible bug)

Report SHA256: `fe97238a6d4c10c7beac8537ea019d652e72c85a47c3c1886a113ffda52cb128`
Witness stamp: `3588304c688fbfcbcdd2f682d0b2c6c97bfc05540fea399bb5c18d933b2c87ee`

Verifier procedure: fetch this file as committed before this section's own
final values were filled in, SHA256 it, concatenate with the session
commit above, SHA256 again — the result should equal the witness stamp.

## Recommended Next Steps

1. Apply the same "cache once, don't recompute from elapsed time" audit to
   any other `performance.now() - someStartTime` pattern in
   `@claude-flow/memory` — this is now a confirmed real bug *family*
   (`CacheManager.clear()` 2026-11-28, `HNSWIndex.getStats()` tonight), worth
   a dedicated grep pass on a future memory-DEEP night rather than assuming
   it was a one-off.
2. `ReasoningBank.detectContradictions()` (flagged tonight by the memory
   scan role) is the structural sibling of the just-merged (2026-12-15)
   `deduplicateMemories()` O(n²)→HNSW-candidate-routing fix: same file, same
   class, same `this.memories` pairwise-cosine double-loop, not touched by
   that fix. If the HNSW-candidate-routing pattern is sound, this is the
   natural next application — a strong, already-scoped candidate for a
   future memory-DEEP night.
3. Investigate the filtered-ANN-at-low-selectivity angle from arXiv:2602.11443
   (IVFFlat beating HNSW at very low selectivity) against Ruflo's own
   2026-12-07 ×3-escalation fix for `searchWithFilters()` — tonight's
   competitor-analyst research suggests the escalation approach may itself
   hit a wall at extreme selectivity the way Qdrant's ACORN does, worth a
   dedicated benchmark on a future night rather than assuming the 12-07 fix
   is sufficient at every selectivity level.
