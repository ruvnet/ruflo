# Memory SOTA Report — 2026-12-08

TL;DR: `HNSWIndex` has three quantization modes (`binary`, `scalar`,
`product`). A prior Dream Cycle (2026-08-25) fixed `product` quantization's
distance computation (it was using generic cosine/euclidean on raw PQ
centroid indices — meaningless). Tonight found the identical bug still
unfixed for `scalar` and `binary`, plus a second copy of it in the
fast-path pre-normalization guard. The `scalar` fix is a clean, large,
reproducible win (recall@10: 0.67 → 0.92). The `binary` fix is mechanically
correct but its measured effect is NOT statistically distinguishable from
baseline, due to HNSW's unseeded level-assignment randomness plus a
second, separate, not-fixed-tonight bug discovered along the way:
`binaryQuantize()`'s bit-packed storage silently corrupts data in a
`Float32Array`.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Unconditional/repeated memory consolidation measurably degrades agent memory utility over time, sometimes below no-memory baseline; recommend gating consolidation and keeping raw episodes as fallback | arXiv:2605.12978 (NeurIPS 2026) | A |
| Graph-ANN deletion causes unreachable-node accumulation under sustained update load; LR-RN-style repair cuts unreachable-node growth ~66% | arXiv:2512.06200; CEUR-WS Vol-4250 2026 | A |
| TierMem: provenance-linked tiered memory, escalate to raw evidence only when summary insufficient, near-raw accuracy at lower query cost | arXiv:2602.17913 (ICLR 2026), code available | A |
| FadeMem: biologically-inspired active forgetting (decay-then-fuse, not hard delete), 45% storage reduction | arXiv:2601.18642 | B |
| CrewAI's unified `Memory` class ships an explicit exponential recency-decay formula + LLM-adjudicated consolidation + a provenance field — the most complete shipped agent-memory system surveyed | CrewAI docs, Dec 2026 | A |
| Milvus/Weaviate/Vespa ship native collection/document-level TTL+GC; Qdrant/LanceDB deliberately leave retention to the application layer | Vendor docs (Milvus 2.5.x/2.6.x, Weaviate 1.36 GA, Vespa docs; Qdrant/LanceDB docs+tutorials) | A/B |
| ruflo's plugin registry declares `minClaudeFlowVersion`/`maxClaudeFlowVersion` on every plugin entry but enforces it nowhere in the install path (write-only metadata) | `v3/@claude-flow/cli/src/plugins/store/types.ts:40-41`, grep of `plugins/` tree | A |
| ruflo's `consolidate` background worker and the real EWC++ consolidation pass (`distillLearning()`) are disjoint code paths — CLAUDE.md's documented RETRIEVE→JUDGE→DISTILL→CONSOLIDATE pipeline is real and tested, but unreachable from the worker literally named `consolidate` | `v3/@claude-flow/cli/src/services/worker-daemon.ts:1910-2006`; `v3/@claude-flow/cli/src/memory/intelligence.ts:312-425` | A |

## Ruflo Current Capability

`HNSWIndex` (`v3/@claude-flow/memory/src/hnsw-index.ts`) supports binary,
scalar, and product quantization via `Quantizer.encode()`. Product
quantization's distance dispatch was fixed 2026-08-25
(`productQuantizeDistance()`, gated by `isProductQuantized()`). Scalar
quantization encodes each vector independently as
`[min, range, code_0..code_{n-1}]`; binary packs sign bits 32-per-word into
a `Float32Array`. Neither had a matching distance function — `distance()`
fell through to generic cosine/euclidean on the raw encoded arrays, and the
fast-path guards in `addPoint()`/`search()` had the identical gap (only
checked `isProductQuantized()`), so `distanceOptimized()`'s cosine fast
path also silently used wrong distances. Per repo-wide grep, no in-repo
caller sets `quantization.type` to `'binary'` or `'scalar'` today — both
are first-class, documented, public options with zero current production
callers, so this was a latent bug waiting for the next consumer.

## Competitor Comparison

| Vendor/Framework | Mechanism | Grade |
|---|---|---|
| CrewAI | Unified `Memory`: exponential recency decay (`0.5^(age/half_life)`, default 30d) + LLM-adjudicated consolidation (>0.85 sim) + provenance tag; no auto-expiry (decay re-ranks, doesn't delete) | A |
| Milvus | Dual-mode TTL (collection-level seconds or per-entity field); mature, self-hosted + managed | A |
| Weaviate | Native per-collection TTL, 3 anchor modes, GA since v1.36; tenant-level lifecycle still separate/less automated | B |
| OpenAI (vector stores) | Native `expires_after` policy anchored on `last_active_at`; mature but file/index-level, not per-memory | B |
| Vespa | Declarative GC via document-selector expression; battle-tested, generic (not memory-aware) | B |
| LangGraph | TTL real but platform-gated (`langgraph.json`), not in plain `BaseStore`; capacity-bounded eviction still a community proposal | B |
| Qdrant | No native TTL; payload-filter delete-by-query is the documented DIY pattern — explicit scope boundary, not a race to close | C |
| LanceDB | MVCC/version-based compaction (`cleanup_older_than`), not a retention policy — a VACUUM equivalent | C |
| AutoGen | `ChromaDBVectorMemory`/Teachability: pure retrieval, no shipped dedup/forgetting; any exists only as research bolt-ons | C |

**ruflo vs. SOTA on its three "advanced" memory primitives** (independent competitor-analyst verdict): **behind** on contradiction detection (`ReasoningBank.detectContradictions()`'s 0.8-similarity/0.4-quality-gap heuristic vs. 2026's taxonomy-aware/logic-based/bitemporal approaches, and behind CrewAI's shipped LLM-adjudicated consolidation); **unclear, not provably ahead** on causal recall (`causalRecall` controller freshly wired 2026-11-13, but delegates entirely to the external `agentdb` package's `CausalRecall` class — not audited); **roughly matching, slightly behind** on confidence decay (`LearningBridge.decayConfidences()`'s linear, non-importance-weighted decay vs. CrewAI's and FadeMem's exponential/importance-weighted designs).

## Hypothesis

Given an `HNSWIndex` configured with `quantization.type = 'scalar'` or
`'binary'` and the default `metric: 'cosine'`, when `distance()` is
extended to dispatch scalar-quantized vector pairs to a new
`scalarQuantizeDistance()` (per-vector min/range dequantization + squared
Euclidean) and binary-quantized pairs to a new `binaryQuantizeDistance()`
(Hamming distance via XOR-popcount), mirroring the existing
`isProductQuantized()` branch, and the `addPoint()`/`search()`
pre-normalization guards are extended the same way, then recall@10 against
a brute-force (unquantized) ground truth should improve substantially for
scalar quantization and should improve, but not necessarily reach
statistical significance, for binary quantization (due to a separately-
disclosed, not-fixed-tonight bit-packing precision bug), subject to: the
product-quantization path and the default unquantized path must be
unchanged; existing `hnsw-quantization.test.ts`/
`hnsw-serialization-quantization.test.ts` pass unmodified; package test
suite has zero new failures.

## Benchmarks

Synthetic clustered corpus (8 Gaussian blobs, N=1500, dim=64, seeded
xorshift32 RNG), ground truth = brute-force squared-Euclidean top-10 on
unquantized vectors, 30 queries, `efConstruction=100`, `ef=200` at query
time. Baseline measured via `git stash` on `hnsw-index.ts` only (test file
kept in place), repeated 3x each:

| Config | Pre-fix recall@10 | Post-fix recall@10 |
|---|---|---|
| Unquantized (sanity) | n/a | 0.880 (deterministic) |
| Scalar (8-bit) | 0.670 | **0.920 (deterministic, 3/3 runs)** |
| Binary | 0.067 / 0.080 / 0.083 | 0.073 / 0.090 / 0.097 / 0.103 |

Scalar's improvement is large and perfectly reproducible. Binary's pre/post
ranges **overlap** (max pre-fix 0.083 vs. min post-fix 0.073) — the fix is
mechanically correct (verified by a deterministic unit test of
`binaryQuantizeDistance()`'s Hamming arithmetic against hand-computed
values) but this benchmark can't cleanly show a significant binary recall
gain, both because Hamming distance over 2 packed 32-bit words is
tie-heavy at this dimensionality, and because of a disclosed
`Float32Array` packing-corruption bug (`new Float32Array(1)[0] = (1 << 31) | 1`
stores `-2147483648`, not the intended `-2147483647` — float32's 24-bit
mantissa can't hold every 32-bit pattern).

A small Darwin-style bounded sweep of scalar quantization's `bits`
parameter found: `bits=4` → recall 0.327 (too lossy); `bits=8` (default) →
0.920, 4x compression; `bits=16` → 1.000, 2x compression. Weighted fitness
(STEP 12.1 formula) scores bits=16 and bits=8 within 0.3% of each other —
evidence the shipped default is near-Pareto-optimal; not recommending a
default change from this single-corpus sweep.

## Evaluation

Evaluated by running the package's real vitest suite against both code
states (git-stash isolated). `tsc --noEmit` clean both before and after.
Full package suite: 763/764 passing both before and after (the 1 failure,
`auto-memory-bridge.test.ts`'s read-only-file test, reproduces identically
pre-fix — environmental, root bypasses `chmod 0o444`, not caused by this
candidate). `hnsw-quantization.test.ts`/`hnsw-serialization-quantization.test.ts`
(the 2026-08-25/10-03 product-quantization fixes) still pass unmodified —
quality invariant holds. An independent adversarial-critic subagent re-derived the Hamming/
dequantization arithmetic by hand and independently reproduced both the
baseline and the packing-corruption repro. Its own numbers: scalar
pre-fix 0.670 / post-fix 0.920 (exact match, 3/3) — **ACCEPT**. Binary
pre-fix 0.067-0.090 / post-fix 0.107-0.113 — a slightly tighter uplift
than this session's own run, but still within a ~7-11% noise regime
against the 88% unquantized baseline — **ACCEPT (mechanical correctness)
/ INCONCLUSIVE (effectiveness)**, matching this session's framing. It
flagged one unrelated `pnpm-lock.yaml` diff (reverted — pure dependency-
resolution noise, not part of the candidate) and two doc-clarity nits
(both fixed). Final verdict: **ACCEPT-scoped** — scalar's fix is full
ACCEPT-quality; binary's is correct but not-yet-measurably-effective.

## Darwin Results

See Benchmarks above — bits=4/8/16 sweep on scalar quantization, 1
generation, 3 candidates (well within the 3-generation/4-candidate cap).
No parameter-space exploration applies to the binary/scalar distance-
dispatch fix itself (it is a discrete correctness fix, not a tunable
hyperparameter), so Darwin's bounded-optimization step was scoped to the
one genuinely tunable parameter this candidate's fix unlocked meaningful
measurement of.

## SOTA Proof & Witness

Session commit (parent): `097b09ae850a71b8fda938f49469e35b9c1f8d91`.
Evaluation receipt:
`v3/@claude-flow/memory/src/hnsw-scalar-binary-quantization.test.ts`
(6 tests: 2 corpus-based recall benchmarks, 2 deterministic distance-math
unit tests, 1 compression-ratio check, 1 binary smoke check); full package
suite 763/764 passing both pre- and post-fix (1 pre-existing environmental
failure); `tsc --noEmit` 0 errors both ways. Independent adversarial-critic
subagent re-derivation: scalar ACCEPT, binary ACCEPT (mechanical) /
INCONCLUSIVE (effectiveness).

Witness stamp computed over this file's final SHA256 + the session commit:
- Report SHA256: `d499d365d94af8b3f5e8262b81e24e4968546dd683dd7eaf7bbd007a821c8642`
- Witness stamp: `a4d57a72ee4fe48dc6eea928d51c2f724c0323c41ab6d48670304f5033bb9dc4`

Verifier procedure: fetch the raw gist, compute SHA256, concatenate with
the session commit above, compute SHA256 again — result must equal the
witness stamp.

## Recommended Next Steps

1. **Human review + merge** — scalar is ACCEPT-quality (large,
   reproducible, independently-verified); binary is correct-but-not-yet-
   measurably-effective, disclosed as such, worth merging for correctness
   alone.
2. **Fix `binaryQuantize()`'s `Float32Array` packing-corruption bug**
   (move packed-bit storage to `Int32Array`/`Uint32Array`) — deeper,
   higher-severity, touches the persistence format; deserves its own
   dedicated memory-rotation night, not bundled into tonight's patch.
3. **Investigate HNSW delete-causes-unreachable-nodes** (arXiv:2512.06200's
   LR-RN/MN-RU repair pattern) on a future night — scored highest (4.65) of
   tonight's 11 candidates but deliberately deferred in favor of the
   lower-regression-risk quantization fix; touches the hot insert/delete
   path every caller uses, so it needs its own design+evaluation session.
