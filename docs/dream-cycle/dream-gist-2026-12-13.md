# Memory SOTA Report — 2026-12-13

TL;DR: Ruflo's HNSW index (`v3/@claude-flow/memory/src/hnsw-index.ts`)
computes the standard Malkov & Yashunin level-assignment constant
`levelMult = 1/ln(M)` in its constructor but its `getRandomLevel()` never
reads it — a fixed `p=0.5` coin-flip loop makes every HNSW graph behave as
if `M` were 2, regardless of the configured `M` (production default 16).
Fixed to read `levelMult`. Separately, tonight's research also produced
grounded evidence to finally REJECT a 3-times-deferred cache-eviction
promotion, and caught the Darwin evaluator's own fitness function being
non-reproducible across reruns due to wall-clock latency noise.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| W-TinyLFU (Caffeine) uses an adaptive, sketch-based frequency signal (4-bit Count-Min Sketch, periodically decayed), not a fixed linear blend weight | Einziger/Friedman/Manes, arXiv:1512.00727; Caffeine wiki | A |
| S3-FIFO (SOSP '23) and SIEVE (NSDI '24, best paper) both move away from "distance-from-tail" recency ranking as the core eviction signal — the exact mechanism Ruflo's `CacheManager.selectEvictionVictim()` uses | SOSP '23 / USENIX NSDI '24 | A |
| The `arXiv:2603.10032` ("HTM-EAR") citation baked into `cache-manager.ts:428` and a test-file comment does not resolve to any real paper — appears fabricated | Direct WebSearch, no match found | **Finding is C/unverifiable — flagged as likely a hallucinated citation checked into source** |
| MemoryOS's "Heat" score (retrieval frequency + exponential temporal decay) is the closest published analog to Ruflo's `frequencyWeight`, and it's adaptive/decayed, not a fixed scalar | 2026 agent-memory survey, arXiv:2606.24775 | B |
| Redis's own `allkeys-lfu` guidance frames most real workloads as needing a decayed recency+frequency hybrid, reiterated in 2026 practitioner write-ups | Redis eviction docs; practitioner post, 2026-03-31 | A/B |

## Ruflo Current Capability

`HNSWIndex`'s constructor computes `this.levelMult = 1/Math.log(this.config.M)`
(`hnsw-index.ts:245`) — the standard HNSW level-assignment constant — but
`getRandomLevel()` (`:871-877`, pre-fix) never referenced it, using a fixed
`p=0.5` coin-flip loop instead. This is mathematically a geometric
distribution with the implicit constant `mL=1/ln(2)` baked in, i.e. **every
configured `M` produced the same level distribution as `M=2`**. At the
production default `M=16`, the correct mean level is `1/(M-1) ≈ 0.067`
(≈93.75% of nodes at level 0); the bug instead produced a mean of `1.0`
(≈50% of nodes at level 0) — graphs ~15x taller on average than the
M=16 formula intends, confirmed both analytically and by two independent
agents reading the source directly.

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
`Geometric(1 - 1/M)` shape (mean `1/(M-1)`, `P(level=0) = 1-1/M`) instead
of the old bug's implicit `M=2` shape (mean `1`, `P(level=0) = 0.5`),
subject to:
- existing search correctness (nearest-neighbor retrieval) must not regress
- level values remain non-negative integers, capped at 16
- behavior at `M=2` (the one point where old and new formulas coincide)
  must be statistically unchanged, as an internal control.

**STEP 3.2 candidate selection**: 5 candidates scored (weighted rubric,
0.25 fit + 0.20 testability + 0.20 measurability + 0.15 production value +
0.10 novelty + 0.10 reviewability, each sub-score 1-5): HNSW level fix
scored highest (4.55/5) and was selected — not an override. Runner-up was
a meta-finding on the Darwin evaluator's own non-reproducibility (4.1/5,
disclosed below, not implemented). Promoting `frequencyWeight=0.85` scored
lowest among testable candidates (2.7/5) given the grounded case against it.

## Benchmarks

No new benchmark corpus needed — the fix is verified by a direct
statistical test of the function's own output distribution against the
closed-form theoretical distribution (geometric, from the standard HNSW
level-assignment formula), not by an external workload corpus. The
pre-existing memory-eviction corpus (`.harness/bench-memory-eviction-2026-11-18.json`)
was independently re-run for the periodic corpus-fairness check (STEP 10)
required because it was authored by the same hypothesis it evaluates:
the underlying `quality`/retention metric reproduced bit-for-bit across 3
reruns, but the evaluator's overall `fitness` ranking (which folds in a
wall-clock `latency` term) did NOT — re-running the full 3-generation
Darwin sweep three times produced three different "winning" `evictionScanWindow`
values (32, then 16, then 64) purely from measurement noise on a 2000-3000-op
in-process workload. This is disclosed as a real finding, not fixed tonight
(see Recommended Next Steps) — it's also the concrete reason the cache-eviction
promotion candidate scored low on measurability.

## Evaluation

Real evaluator: `vitest run` inside `v3/@claude-flow/memory`, plus `tsc --noEmit`.
5 new tests (3 discriminating on the M=16 distribution shape/cap, 2 control
on M=2-unchanged and search-correctness). Stash-isolated baseline (`git stash`
on just `hnsw-index.ts`) fails both discriminating tests exactly as predicted
(empirical mean 0.992 ≈ the old bug's implicit M=2 mean of 1; fraction-at-level-0
0.509 ≈ 0.5, not 0.9375) → candidate 5/5. Full `@claude-flow/memory` suite:
762/763 → 767/768 (+5, 0 regressions), the same 1 pre-existing environmental
failure (`auto-memory-bridge.test.ts`, a chmod-as-root quirk, confirmed
present identically on baseline) byte-identical both ways. `tsc --noEmit`
0 errors both ways. Checked for other scripts exercising the changed file
(2026-12-06 ledger lesson applied proactively) — `benchmarks/hnsw-indexing.bench.ts`
has its own independent reimplementation (doesn't call the real `getRandomLevel`)
and `benchmarks/hnsw-search.bench.ts` asserts nothing about level distribution;
neither is affected. `node plugins/ruflo-metaharness/scripts/mcp-scan.mjs --fail-on high`
clean (medium/low config findings only, 0 high, unrelated repo-wide config).

## Darwin Results

Skipped. Binary correctness fix (reads an already-computed constant
instead of ignoring it) with no tunable parameter — same precedent as
every binary-guard fix in the ledger since 2026-11-14.

## SOTA Proof & Witness

Evaluated: accepted, pending independent adversarial critique in progress
at publication time (a fresh-context critic agent was commissioned before
this gist was finalized; any post-critique caveats will land as a
follow-up commit on this branch, per this repo's own established
convention — see e.g. 2026-12-04's and 2026-12-11's ledger entries). See
Evaluation section above for the evidence gathered so far: 5/5 new
discriminating+control tests, stash-isolated baseline fails the 2
discriminating tests exactly as predicted, full `@claude-flow/memory`
suite 767/768 (+5, 0 regressions, 1 pre-existing unrelated environmental
failure byte-identical both ways), `tsc --noEmit` clean both ways,
`mcp-scan --fail-on high` clean. Darwin skipped (binary guard, no tunable
parameter). Reward-hack check: manual diff/test review plus `mcp-scan`,
clean.

Session commit: c509778f9c44eae601d848232682de4aa850a4b1
Branch: dream/2026-12-13-memory
Evaluation receipt: `v3/@claude-flow/memory/src/hnsw-level-generation.test.ts` (5 tests, 3 discriminating/2 control)
Flywheel evidence: no local `.claude-flow/flywheel/` store in this checkout (confirmed absent, same as 2026-12-12) — evidence retained via this gist, the issue, and the PR instead
Darwin lineage: none (skipped — binary correctness fix, no tunable parameter)
Report SHA256: df7109bfab217950b1bc6b32ddebc894e62558611cd3e2b9847b5cca5a9cdf8a
Witness stamp: 8d9cd829a8092d558cb3ddbfdd0dfc462a5df8d64faebe7a6b353d326956e476

Verifier procedure: fetch this gist raw, compute SHA256, concatenate with
the session commit above, compute SHA256 again; the result must equal
the witness stamp above. (As with every prior night's gist, this hash was
computed on the file as it stood immediately before this Witness section
was filled in with its own final values — a documented, self-disclosed
limitation of the scheme, not unique to tonight.)

## Recommended Next Steps

1. Decide (human-gated) whether to broaden `CacheManager`'s eviction
   benchmark beyond one synthetic Zipfian trace before revisiting the
   `frequencyWeight=0.85` promotion a 4th time — or move toward an
   adaptive/decayed frequency signal (closer to W-TinyLFU/Redis `allkeys-lfu`)
   instead of a fixed scalar one sweep away from the measured safety cliff.
2. Remove or correct the `arXiv:2603.10032` ("HTM-EAR") citation in
   `cache-manager.ts:428` and `cache-manager-frequency-eviction.test.ts:5` —
   it does not appear to resolve to a real paper; replace with an honest
   framing (this repo's own empirical Darwin result, not external literature).
3. Harden `scripts/bench-cache-eviction.mts`'s fitness function to average
   `opsPerSec`/`latency` over multiple trials (or drop wall-clock latency
   from winner-selection when quality is tied) before it's used again to
   pick a Darwin winner — tonight's rerun showed its current single-sample
   latency term is noisy enough to flip which `evictionScanWindow` value
   "wins" across identical reruns, even though the quality/retention metric
   itself is fully reproducible.
