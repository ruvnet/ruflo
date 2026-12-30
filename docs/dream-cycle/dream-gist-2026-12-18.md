# Memory SOTA Report — 2026-12-18

**TL;DR**: In 2026, every mainstream HNSW implementation (hnswlib, and — per Qdrant's own
engineering writeup — Qdrant's build-time pruning) uses the original HNSW paper's
diversification-aware neighbor-selection heuristic (Algorithm 4), not naive "M closest."
Ruflo's `HNSWIndex` used naive "M closest" in both `selectNeighbors()` and
`pruneConnections()` — and last night (2026-12-13) that gap turned out to be load-bearing:
a separately real `getRandomLevel()` fix was shipped and reverted same-night because it
regressed real recall@10 (0.9995 -> 0.960 mean, worst case 0.737, 4/40 trials breaching the
0.85 floor), since the bug's accidentally-flat graphs only navigated well *because* of the
naive selection rule. Tonight pairs both fixes — exactly as last night's postmortem
recommended — and the regression disappears: a reproduction of the same 40-trial/N=1500/M=16
methodology shows mean/worst recall@10 at **1.0000/1.0000**, strictly better than both the
original buggy baseline (0.9999/0.9967) and the reverted fix-alone attempt (0.9432/0.7933).

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| hnswlib's reference `getNeighborsByHeuristic2` implements exactly Algorithm 4's diversification rule (reject a candidate if any already-selected neighbor is closer to it than the base point is), with a "keep pruned connections" top-up at layer 0 | direct fetch of `nmslib/hnswlib`'s `hnswalg.h` from GitHub, this session | **A** |
| Qdrant's own 2026 engineering blog (PipNN build-pruning article) describes its HNSW build pruning as applying "the heuristic HNSW applies when it inserts a point," matching the same diversification mechanism | Qdrant engineering blog, this session | **B** |
| Milvus's `knowhere` search core embeds `hnswlib` directly rather than reimplementing neighbor selection | secondhand blog summary, not independently verified against current `knowhere` source this session | **C** |
| A naive-closest neighbor-selection rule can make a separate, correct level-assignment fix regress real recall — not merely a latency/memory tradeoff, a correctness interaction | this session's own reproduction, below | **A** |

## Ruflo Current Capability

`v3/@claude-flow/memory/src/hnsw-index.ts`'s `getRandomLevel()` used a fixed p=0.5 coin-flip
loop instead of reading the already-computed `levelMult = 1/ln(M)` field — correct only at
M=2, always behaving as if M were 2 regardless of the configured M (production default 16).
`selectNeighbors()`/`pruneConnections()` both used plain "M closest," with no diversification
step at all. Both gaps are real and independent; the interaction between them (not either
alone) is what caused last night's regression.

## Competitor Comparison

| System | Diversification heuristic? | Evidence |
|---|---|---|
| hnswlib (nmslib) | Yes — `getNeighborsByHeuristic2`, Algorithm 4 | Grade A, direct source read |
| Qdrant | Yes, per own description of build pruning | Grade B, vendor blog |
| Milvus (via knowhere→hnswlib) | Likely yes, inherited from hnswlib | Grade C, unverified this session |
| Weaviate (go-hnsw) | Not independently confirmed this session | Grade C, not verified |
| Ruflo `HNSWIndex` (pre-tonight) | **No** — naive M-closest only | Direct source read |

## Hypothesis

Given HNSW construction/search at the production default M=16 under cosine/euclidean
distance, when `getRandomLevel()` is corrected to use the standard `levelMult` formula AND
`selectNeighbors()`/`pruneConnections()` are replaced with the paper's diversification
heuristic (plus a `keepPrunedConnections` top-up) AND level assignment is made optionally
seedable, then empirical recall@10 over a seeded 40-trial sweep should not regress versus
the pre-fix baseline, subject to: worst-case recall@10 must stay above 0.85 in every trial;
the empirical level distribution must match the theoretical geometric shape within sampling
tolerance; and the full test suite must stay green outside new tests.

## Benchmarks

40-trial sweep, N=1500, dim=64, 8 clusters, 30 queries/trial, k=10, M=16 (same methodology
as 2026-12-13, reproduced independently tonight against a freshly built `dist/`):

| Variant | mean recall@10 | worst recall@10 | trials ≤0.85 |
|---|---|---|---|
| (a) Original baseline (coinflip level-gen + naive select) | 0.9999 | 0.9967 | 0/40 |
| (b) Fix-alone (correct level-gen + naive select) — 2026-12-13's reverted attempt | 0.9432 | 0.7933 | 5/40 |
| (c) Tonight's paired fix (correct level-gen + heuristic select) | **1.0000** | **1.0000** | **0/40** |

A smaller, CI-sized version of this sweep (20 trials, N=800, dim=32) ships as
`hnsw-recall-regression.test.ts`, asserting the same shape (mean>0.95, worst>0.85, 0 below
floor) as an ongoing regression guard, so this exact failure mode can't silently recur.

## Evaluation

Real evaluator: `vitest run` + `tsc --noEmit` in `v3/@claude-flow/memory`. 13 new
discriminating/control tests across 3 files (level-assignment formula, selection heuristic
unit tests, recall sweep). Full package suite: 770 passed / 1 failed (1 pre-existing,
disclosed-repeatedly environmental chmod-as-root failure in `auto-memory-bridge.test.ts`,
unrelated — confirmed unchanged via stash-isolation, independently re-confirmed by the critic
below). `tsc --noEmit` clean. Checked other scripts exercising `hnsw-index.ts` (2026-12-06's
own lesson): `hnsw-search.bench.ts` imports the real class and runs clean under
`vitest bench`; `hnsw-indexing.bench.ts` has its own independent reimplementation,
unaffected. `mcp-scan.mjs --fail-on high`: 0 high findings. `@claude-flow/memory` is a
non-bundled leaf (publishing rules) — version bumped 3.4.3→3.4.4 with the matching CLI
pin/lockfile specifier (a single surgical specifier-line edit, not a full `pnpm install` —
an earlier full install in this session drifted ~20 unrelated transitive versions into
`pnpm-lock.yaml` and was reverted before commit, per the 2026-12-07 ledger lesson);
`audit-leaf-versions-published.mjs` correctly flags 3.4.4 as not yet on the npm registry,
same disclosed, expected gap as 2026-12-07 (needs a human-authorized `npm publish`, out of
scope here).

## Adversarial Evaluator

**Verdict: CONFIRMED-WITH-CAVEATS**, independent fresh-context critic (own `git diff` read,
own math re-derivation, own full-suite + `tsc` reruns, own stash-isolation of the
pre-existing failure, own 3-way recall reproduction via monkey-patching the *real* class
rather than a parallel reimplementation). Independently reproduced the regression at M=16
*and* M=8 (mean 0.956/0.949, worst 0.736/0.804 for fix-alone vs. 1.000/1.000 for tonight's
paired fix both times) — the bug class generalizes beyond M=16. Ran a generalization probe
this session didn't: on a **uniform-random (non-clustered) corpus**, all three variants
(original/fix-alone/paired) score 1.000/1.000 — the regression is specific to clustered data
(consistent with the mechanism: naive-closest selection only clusters connections badly when
nearby points are themselves spatially clustered). All shipped tests use clustered corpora,
so this is disclosed as a real but non-blocking scope caveat, not fixed tonight. Found and
this session fixed forward: `(seed >>> 0) || 1` aliased `seed=0`/`seed=1` to the same PRNG
state (test/benchmark-only impact, `seed` stays unset in production) — fixed by dropping the
unnecessary zero-guard (`nextRandom()`'s first step already perturbs away from 0), with a new
discriminating test. Found and disclosed, not fixed (non-blocking, inherent to correct
diversification rather than a new inefficiency): insert-time cost is **~1.29x slower**
(N=3000, dim=64, M=16) under the heuristic-select path vs. the old naive-closest sort, from
`selectByHeuristic`'s O(candidates×M) pairwise distance work — an accepted recall-for-latency
tradeoff, same complexity shape as hnswlib's own reference implementation, not previously
stated explicitly in this session's own evidence. No reward-hacking found: no threshold
weakening, no gold-answer tampering, no cherry-picked corpus; the critic's own numbers
(different trial counts/seeds) hold the same qualitative conclusion as this session's.

## Darwin Results

Skipped. This is a structural/binary correctness fix (diversification heuristic is either
applied correctly or it isn't), not a continuous tunable — same precedent as every
binary-guard fix since 2026-11-14. The one optional paper-level knob (`extendCandidates`,
Algorithm 4 lines 3-7) is out of scope for tonight's patch size and, with recall@10 already
at the 1.0 ceiling on this benchmark, there is no fitness gradient left to explore it
against; flagged as a possible future micro-optimization target, not implemented.

## SOTA Proof & Witness

Session commit: `9c032d260830b225d9c75e995d664b1a8cdfe625`
Report SHA256: `e18ddd82427edd56159ea68434151826b2e8b6a39622cf4b117db6a6c228989c`
Witness stamp: `5fb674df79f0d922a04f5a2bed5a96aa5c886c17a5e1850faaf76a7d4aeed939`
Evaluation receipt: `v3/@claude-flow/memory` vitest run, 770/771 passed (1 pre-existing),
`tsc --noEmit` clean, independently reproduced by a fresh-context adversarial critic
(verdict CONFIRMED-WITH-CAVEATS, see Adversarial Evaluator section above).
Flywheel evidence identity: none (no local `.claude-flow/flywheel/` store this session;
evidence retained via this gist + the linked issue/PR).
Darwin lineage identity: none (Darwin skipped, see Darwin Results above).

Verifier procedure: fetch this file as committed at the witness-stamp commit, compute its
SHA256, concatenate with the session commit above, SHA256 again — result must equal the
witness stamp. (As with every prior night's gist, the hash above is of this file's content
immediately before this Witness section's own values were inserted, per STEP 16's
established convention — re-verification should treat the Report SHA256 as the checksum of
record, not attempt to reproduce it by hashing the file inclusive of this section.)

## Recommended Next Steps

1. Review and merge the paired `getRandomLevel()` + `selectByHeuristic()` fix — small
   (two methods + one new config field), independently reproducible, and the regression
   class it closes is now guarded by `hnsw-recall-regression.test.ts` in CI.
2. A human should run `npm publish` for `@claude-flow/memory@3.4.4` (and verify
   `audit-leaf-versions-published.mjs` goes clean) before this train's next release —
   otherwise this fix ships source-only and the CLI's pin can't resolve for fresh installs.
3. A future memory/performance night should measure the critic-found **~1.29x insert-time
   cost** at production corpus sizes (it's an expected recall-for-latency tradeoff, same
   complexity shape as hnswlib, but not yet quantified beyond this session's N=3000 probe),
   and separately extend the recall-regression guard to a non-clustered corpus variant, since
   the critic found the regression this fix closes is clustered-data-specific.
