# Memory SOTA Report — 2026-12-13 (REJECTED, post-publication correction)

**Correction notice (same session, before human review):** this report
initially shipped as ACCEPT. After publication, CI's full test suite
caught a real recall regression this session's own pre-push evaluation
missed. The candidate has been **reverted** and the verdict changed to
**REJECT**. This is the corrected version of record; see "What Actually
Happened" below for the full story. Per this repo's own precedent (the
2026-12-06/2026-12-07 addenda), a caught-after-the-fact correction is
disclosed here rather than quietly amended.

TL;DR: Ruflo's HNSW index computes the standard Malkov & Yashunin
level-assignment constant `levelMult=1/ln(M)` but never reads it — every
HNSW graph behaves as if `M` were 2, regardless of the configured `M`
(production default 16). Fixing that formula is mathematically correct,
but a full regression sweep shows it is **not a safe fix on its own**:
real search recall@10 on an existing clustered-corpus test drops from a
baseline mean of 0.9995 (0/40 trials below 0.85) to a mean of 0.960
(4/40 trials below 0.85, worst case 0.737) once graphs actually take the
intended M=16 shape. The accidental M=2-shaped bug was, in effect,
load-bearing: it was quietly protecting this repo's simplified (non-
diversified) neighbor-selection heuristic from a real navigability
weakness that only manifests on correctly-tall graphs. Separately,
tonight's research also produced grounded evidence to finally REJECT a
3-times-deferred cache-eviction promotion, and caught the Darwin
evaluator's own fitness function being non-reproducible across reruns.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| W-TinyLFU (Caffeine) uses an adaptive, sketch-based frequency signal (4-bit Count-Min Sketch, periodically decayed), not a fixed linear blend weight | Einziger/Friedman/Manes, arXiv:1512.00727; Caffeine wiki | A |
| S3-FIFO (SOSP '23) and SIEVE (NSDI '24, best paper) both move away from "distance-from-tail" recency ranking as the core eviction signal — the exact mechanism Ruflo's `CacheManager.selectEvictionVictim()` uses | SOSP '23 / USENIX NSDI '24 | A |
| The `arXiv:2603.10032` ("HTM-EAR") citation baked into `cache-manager.ts:428` and a test-file comment does not resolve to any real paper — appears fabricated | Direct WebSearch, no match found | **Finding is C/unverifiable — flagged as likely a hallucinated citation checked into source** |
| MemoryOS's "Heat" score (retrieval frequency + exponential temporal decay) is the closest published analog to Ruflo's `frequencyWeight`, and it's adaptive/decayed, not a fixed scalar | 2026 agent-memory survey, arXiv:2606.24775 | B |
| Redis's own `allkeys-lfu` guidance frames most real workloads as needing a decayed recency+frequency hybrid, reiterated in 2026 practitioner write-ups | Redis eviction docs; practitioner post, 2026-03-31 | A/B |
| The original HNSW paper's neighbor-selection heuristic (Algorithm 4, `SELECT-NEIGHBORS-HEURISTIC`) includes a diversification criterion specifically to avoid the kind of poor navigability a naive "M closest" selection produces on taller graphs | Malkov & Yashunin 2016, §4 | A |

## Ruflo Current Capability

`HNSWIndex`'s constructor computes `this.levelMult = 1/Math.log(this.config.M)`
(`hnsw-index.ts:245`) but `getRandomLevel()` never referenced it, using a
fixed `p=0.5` coin-flip loop instead — mathematically a geometric
distribution with the implicit constant `mL=1/ln(2)` baked in, i.e. every
configured `M` produced the same level distribution as `M=2`. At `M=16`
the correct mean level is `1/(M-1) ≈ 0.067`; the bug instead produced a
mean of `1.0`. **This part of the finding is confirmed correct and not in
dispute.** What tonight's own evaluation discovered is that `selectNeighbors()`
(`hnsw-index.ts:1081-1092`) uses a naive "take the M closest candidates"
heuristic rather than the paper's diversification-aware heuristic, and
this simplification is measurably worse at navigating the correctly-tall
M=16 structure than it is at navigating the bug's accidentally-flat M=2
structure — see "What Actually Happened" below.

Separately: `CacheManager`'s optional frequency-blended eviction
(`frequencyWeight`/`evictionScanWindow`) is live, unit-tested code, reached
structurally through `TieredCacheManager` (`controller-registry.ts:926`,
wired into the real CLI memory bridge), but **zero production call site —
including the default-constructed `CacheManager` inside `AgentDBAdapter`,
the backend every live memory path uses — ever sets `frequencyWeight` away
from its implicit default of pure LRU.** A 2026-11-18 Darwin sweep found
`frequencyWeight=0.85` beats 0 on a synthetic benchmark (fitness 0.825 →
0.8512), but this has sat "flagged for governance review" for three
ledger entries (11-28, 12-02, 12-07) without being promoted or rejected.

## Competitor Comparison

| Competitor / reference | What they do for recency/frequency-aware retention | Grade |
|---|---|---|
| LangGraph | TTL + `keep_latest` count-based pruning; long-context handled by summarization, not cache replacement — a storage-pruning problem, not cache theory | B |
| AutoGen | No documented in-process eviction at all; memory delegates to a pluggable external store, so eviction is that store's problem by design | C (confirmed absence, not a gap in search) |
| CrewAI | Unified `Memory` class (v1.15+) with no automatic eviction; an LRU exists only in the third-party `crewai-ts` port, not core | B |
| Caffeine / W-TinyLFU | Adaptive sketch-based frequency estimator + segmented LRU — the reference hybrid design | A |
| Redis `allkeys-lfu` | Tunable `lfu-log-factor`/`lfu-decay-time` — decay IS the recency blend, continuously re-estimated, not a one-time fixed weight | A |
| mem0 / Zep | Semantic/temporal (LLM-decided delete, bi-temporal invalidation), not access-count driven; MemoryOS (sibling research system) is the closest frequency+decay analog | B |

Synthesis: a single hand-tuned fixed `frequencyWeight` is a defensible v1
simplification versus Caffeine/W-TinyLFU's adaptive design, but it is
*behind* 2026 production practice, not ahead of it — and it's one sweep
away from a real safety cliff (successRate drops to 0.833 at weight≥0.95
in Ruflo's own sweep, a single-benchmark result with no external
corroboration). Promoting it now would be premature; this report
**explicitly rejects that promotion** rather than deferring a 4th time
(see Recommended Next Steps).

## Hypothesis

Given HNSW index construction and search at the production default `M=16`,
when `HNSWIndex.getRandomLevel()` is changed to read the already-computed
`levelMult` via the standard `floor(-ln(U) * mL)` formula instead of a
fixed `p=0.5` coin-flip loop,
then the empirical level distribution should match the theoretical
`Geometric(1 - 1/M)` shape instead of the old bug's implicit `M=2` shape,
subject to:
- existing search correctness (nearest-neighbor retrieval) must not regress
- level values remain non-negative integers, capped at 16
- behavior at `M=2` must be statistically unchanged, as an internal control.

**Result: the first two subject-to clauses held under the committed unit
tests (which measure the level-generation function's own output in
isolation) but the hypothesis as a whole is REJECTED** — a clause this
hypothesis didn't originally scope for (real end-to-end search recall on
an existing, independent test) failed. STEP 3.2 candidate selection
originally scored this highest (4.55/5) among 5 candidates and it was
genuinely the best bet going in; the regression was not knowable from the
unit-level tests alone and only surfaced via full-suite CI after push.

## What Actually Happened (post-publication correction)

This session's own pre-push evaluation (STEP 8/9) ran only the new
`hnsw-level-generation.test.ts` file plus a full `@claude-flow/memory`
`vitest run` pass — which DID include `hnsw-quantization.test.ts`
(containing a real recall@10 regression test) and reported it green
(762/763 → 767/768, "0 regressions"). That green result was a **false
negative from flakiness, not a clean pass**: `getRandomLevel()` is driven
by the unseeded global `Math.random()`, so the recall test's pass/fail is
itself probabilistic. CI's independent re-run of the full suite on the
pushed commit caught a failure this session's own single run did not.

Once CI flagged it, a decisive 40-trial sweep (seeded corpus/query
selection, unseeded level generation left as-is to match real behavior)
settled the question:

| | Baseline (pre-fix) | Candidate (`levelMult` fix) |
|---|---|---|
| Mean recall@10 (40 trials, N=1500, M=16, ef=200) | 0.9995 | 0.960 |
| Min recall@10 | 0.99 | 0.737 |
| Trials ≤ 0.85 (the test's own threshold) | 0/40 (0%) | 4/40 (10%) |

This is not noise or an unlucky corpus: the bug's accidental M=2-shaped
graphs were, in practice, being navigated *better* by this repo's naive
"M closest" `selectNeighbors()` (`hnsw-index.ts:1081-1092`) than the
correctly-tall M=16-shaped graphs the fix produces. The standard HNSW
paper's neighbor-selection heuristic includes a diversification step
specifically to keep taller, more hierarchical graphs navigable; this
repo's simplified heuristic skips that step, and the level-generation bug
had been silently compensating for the gap since root this index
shipped. **Fixing `getRandomLevel()` alone, without also fixing
`selectNeighbors()`, is a regression, not an improvement, on real
search quality.**

The candidate has been reverted on this branch. The actual `getRandomLevel()`
bug remains real, confirmed, and worth fixing — but only paired with a
proper diversification-aware neighbor-selection heuristic, which is a
larger, two-part change than tonight's "keep the patch small" budget
allows, and deserves its own fresh baseline/candidate evaluation and
adversarial critique on a future memory-DEEP night.

## Benchmarks

The pre-existing memory-eviction corpus (`.harness/bench-memory-eviction-2026-11-18.json`)
was independently re-run for the periodic corpus-fairness check (STEP 10)
required because it was authored by the same hypothesis it evaluates:
the underlying `quality`/retention metric reproduced bit-for-bit across 3
reruns, but the evaluator's overall `fitness` ranking (which folds in a
wall-clock `latency` term) did NOT — re-running the full 3-generation
Darwin sweep three times produced three different "winning" `evictionScanWindow`
values (32, then 16, then 64) purely from measurement noise. Disclosed as
a real finding, not fixed tonight (see Recommended Next Steps).

The existing `hnsw-quantization.test.ts` (Dream Cycle 2026-08-25) served,
unintentionally, as tonight's real evaluation corpus for the reverted
candidate — see "What Actually Happened" above.

## Evaluation

**Original (incomplete) evaluation, pre-push:** 5 new tests on the
level-generation function's own output (3 discriminating, 2 control), all
passing; stash-isolated baseline failed the 2 discriminating tests as
predicted; full `@claude-flow/memory` suite reported 0 regressions —
**this run got lucky and did not surface the recall regression.**
`tsc --noEmit` clean both ways. `mcp-scan --fail-on high` clean.

**Corrected evaluation, post-CI-catch:** 40-trial recall sweep (see table
above) shows a real, reproducible regression. Candidate reverted; `tsc
--noEmit` and the full `@claude-flow/memory` suite are clean again on the
reverted code (762/763, same 1 pre-existing environmental failure as
before this session touched anything).

## Darwin Results

Skipped. The attempted fix was a binary correctness change with no
tunable parameter; moot now that it's reverted.

## SOTA Proof & Witness

Evaluated: **REJECTED**, after an initial incomplete-evaluation ACCEPT
was caught and corrected by CI within this same session, before any human
review. Independent adversarial critique (a separate fresh-context agent)
had already reproduced the stash-isolated baseline and the math derivation
and flagged, as a disclosed-not-measured caveat, exactly the risk that
then materialized: "whether the taller M=16 graphs this fix now produces
change recall/memory/perf at production scale... not a substitute for
running the repo's own benchmark suite." That caveat was correct and
is the reason this verdict changed. Reward-hack check: clean (`mcp-scan`,
manual review) — this was a genuine evaluation gap, not gaming.

Session commit: c509778f9c44eae601d848232682de4aa850a4b1
Branch: dream/2026-12-13-memory
Evaluation receipt: 40-trial recall sweep (table above), reproducible via `scripts/` (see Recommended Next Steps #4)
Flywheel evidence: no local `.claude-flow/flywheel/` store in this checkout — evidence retained via this gist, the issue, and the PR instead
Darwin lineage: none (skipped)
Report SHA256: 7e25519a915faa3b536ded0d5b4aae13cde6cf9cb619dbf5a6a24a865b90db4c
Witness stamp: 4007e11c5b6151765ccd1a9d9a66d1b27deee8750dd6de23b5ece1d91138c60c

Verifier procedure: fetch this gist raw, compute SHA256, concatenate with
the session commit above, compute SHA256 again; the result must equal
the witness stamp above. (As with every prior night's gist, this hash was
computed on the file as it stood immediately before this Witness section
was filled in with its own final values.)

## Recommended Next Steps

1. **Primary recommendation**: a future memory-DEEP night should implement
   `getRandomLevel()`'s `levelMult` fix together with a proper
   diversification-aware `selectNeighbors()` (Malkov & Yashunin Algorithm 4)
   as one paired change, with its own fresh recall-sweep evaluation (reuse
   the 40-trial harness from tonight) before claiming ACCEPT.
2. Add a seeded-PRNG option to `HNSWIndex` (or at least to `getRandomLevel()`)
   so future recall/level-distribution tests aren't themselves subject to
   unseeded-`Math.random()` flakiness — this would have caught tonight's
   regression locally before push, not after.
3. Decide (human-gated) whether to broaden `CacheManager`'s eviction
   benchmark beyond one synthetic Zipfian trace before revisiting the
   `frequencyWeight=0.85` promotion a 4th time — or move toward an
   adaptive/decayed frequency signal instead of a fixed scalar one sweep
   from the measured safety cliff.
4. Harden `scripts/bench-cache-eviction.mts`'s fitness function to average
   `opsPerSec`/`latency` over multiple trials before it's trusted to pick
   a Darwin winner again; and remove/correct the likely-fabricated
   `arXiv:2603.10032` citation in `cache-manager.ts`/its test.
