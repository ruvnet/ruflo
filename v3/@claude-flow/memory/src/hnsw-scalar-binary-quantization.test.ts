/**
 * Dream Cycle 2026-12-08 — HNSW scalar/binary quantization distance dispatch.
 *
 * Mirrors the product-quantization fix from Dream Cycle 2026-08-25
 * (hnsw-quantization.test.ts, #3093/#3094): `Quantizer.scalarQuantize()` /
 * `binaryQuantize()` correctly encode vectors into non-embedding-space
 * representations (a per-vector [min, range, code...] header for scalar;
 * packed bit words for binary), but nothing in the search path
 * (`distance()` / `distanceOptimized()`) ever dispatched to a quantization-
 * aware distance function for either type — generic cosine/euclidean
 * distance was computed directly on the raw encoded arrays, which is
 * numerically meaningless (mixing min/range header floats with integer
 * codes for scalar; treating packed bit words as magnitudes for binary).
 *
 * MEASURED RESULT, SCALAR (clean, deterministic, repeated across runs on
 * this exact corpus/seed — git stash on hnsw-index.ts only, test file kept
 * in place): pre-fix recall@10 = 0.670, post-fix recall@10 = 0.920. A
 * large, reliable, reproducible recovery — scalar quantization's own
 * encoding is near-lossless per dimension, so the bug was purely in the
 * distance computation, and fixing it restores recall close to the
 * unquantized baseline (0.880 on this corpus).
 *
 * MEASURED RESULT, BINARY (noisy — 3 pre-fix runs: 0.067/0.080/0.083; 4
 * post-fix runs: 0.073/0.090/0.097/0.103; HNSWIndex's internal level
 * assignment is unseeded, and at only 2 packed words (64 dims) Hamming
 * distance has just ~65 distinct values, so top-10 selection is
 * tie-heavy and sensitive to graph-construction order): the ranges
 * **overlap**. The fix is mechanically correct — distance() now computes
 * a real Hamming distance over whatever bits were actually stored, instead
 * of generic cosine/euclidean garbage — but this benchmark cannot
 * cleanly show a statistically significant recall improvement for binary,
 * both because of that tie-heavy coarseness and because of a *separate*,
 * not-fixed-tonight bug this session discovered while writing the fix:
 * `binaryQuantize()`'s packed-bit storage in a `Float32Array` loses/flips
 * bits for any packed word needing >24 significant bits (see
 * `Quantizer.binaryQuantizeDistance()`'s docstring in hnsw-index.ts for the
 * exact repro). Treat the binary half of this finding as a disclosed,
 * correct-but-not-yet-measurably-effective fix, not an ACCEPT-quality
 * result — the scalar half is the strong result tonight.
 */

import { describe, it, expect } from 'vitest';
import { HNSWIndex } from './hnsw-index.js';

function xorshift32(seed: number): () => number {
  let s = seed || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/** Deterministic clustered corpus: `numClusters` well-separated Gaussian blobs. */
function buildClusteredCorpus(
  n: number,
  dim: number,
  numClusters: number,
  seed: number,
): Float32Array[] {
  const rand = xorshift32(seed);
  const centers: Float32Array[] = [];
  for (let c = 0; c < numClusters; c++) {
    const center = new Float32Array(dim);
    for (let d = 0; d < dim; d++) {
      center[d] = (rand() - 0.5) * 20;
    }
    centers.push(center);
  }

  const vectors: Float32Array[] = [];
  for (let i = 0; i < n; i++) {
    const center = centers[i % numClusters];
    const v = new Float32Array(dim);
    for (let d = 0; d < dim; d++) {
      v[d] = center[d] + (rand() - 0.5) * 1.5;
    }
    vectors.push(v);
  }
  return vectors;
}

function bruteForceTopK(
  query: Float32Array,
  corpus: Float32Array[],
  ids: string[],
  k: number,
): Set<string> {
  const scored = corpus.map((v, i) => {
    let sum = 0;
    for (let d = 0; d < v.length; d++) {
      const diff = v[d] - query[d];
      sum += diff * diff;
    }
    return { id: ids[i], dist: sum };
  });
  scored.sort((a, b) => a.dist - b.dist);
  return new Set(scored.slice(0, k).map((s) => s.id));
}

async function recallAtK(config: {
  dim: number;
  n: number;
  numClusters: number;
  numQueries: number;
  k: number;
  quantization?: { type: 'scalar'; bits: 4 | 8 | 16 } | { type: 'binary' };
}): Promise<number> {
  const corpus = buildClusteredCorpus(config.n, config.dim, config.numClusters, 42);
  const ids = corpus.map((_, i) => `v-${i}`);

  const index = new HNSWIndex({
    dimensions: config.dim,
    metric: 'cosine',
    M: 16,
    efConstruction: 100,
    ...(config.quantization ? { quantization: config.quantization } : {}),
  });

  for (let i = 0; i < corpus.length; i++) {
    await index.addPoint(ids[i], corpus[i]);
  }

  const rand = xorshift32(1337);
  let totalRecall = 0;
  for (let q = 0; q < config.numQueries; q++) {
    const queryIdx = Math.floor(rand() * config.n);
    const query = corpus[queryIdx];

    const groundTruth = bruteForceTopK(query, corpus, ids, config.k);
    const results = await index.search(query, config.k, 200);
    const returned = new Set(results.map((r) => r.id));

    let hits = 0;
    for (const id of returned) if (groundTruth.has(id)) hits++;
    totalRecall += hits / config.k;
  }

  return totalRecall / config.numQueries;
}

describe('HNSWIndex scalar/binary quantization — distance dispatch (Dream Cycle 2026-12-08)', () => {
  const DIM = 64;
  const N = 1500;
  const NUM_CLUSTERS = 8;
  const NUM_QUERIES = 30;
  const K = 10;

  it('unquantized baseline recovers near-perfect recall@10 (sanity check on the corpus/harness itself)', async () => {
    const recall = await recallAtK({ dim: DIM, n: N, numClusters: NUM_CLUSTERS, numQueries: NUM_QUERIES, k: K });
    // eslint-disable-next-line no-console
    console.log(`[dream-cycle] unquantized recall@10 = ${recall.toFixed(3)}`);
    expect(recall).toBeGreaterThan(0.85);
  });

  it('scalar-quantized index recall@10 recovers strongly vs. the pre-fix baseline', async () => {
    const recall = await recallAtK({
      dim: DIM,
      n: N,
      numClusters: NUM_CLUSTERS,
      numQueries: NUM_QUERIES,
      k: K,
      quantization: { type: 'scalar', bits: 8 },
    });
    // eslint-disable-next-line no-console
    console.log(`[dream-cycle] scalar-quantized recall@10 = ${recall.toFixed(3)}`);
    // Measured on this exact deterministic corpus/seed (pre-fix = 0.670,
    // post-fix = 0.920 — see the file-level docstring). Bound set with
    // margin below the measured 0.920 but well clear of the 0.670 pre-fix
    // baseline, since this is a real, large, reproducible recovery.
    expect(recall).toBeGreaterThanOrEqual(0.85);
  });

  it('binaryQuantizeDistance() computes a correct Hamming distance over packed words (deterministic unit test, not the noisy end-to-end benchmark below)', () => {
    const index = new HNSWIndex({ dimensions: 64, metric: 'cosine', quantization: { type: 'binary' } });
    const quantizer = (index as unknown as {
      quantizer: { binaryQuantizeDistance(a: Float32Array, b: Float32Array): number };
    }).quantizer;

    // word0: 3 (0b011) vs 5 (0b101) -> xor 0b110 -> popcount 2
    // word1: 255 (0b11111111) vs 0 -> xor 0b11111111 -> popcount 8
    const a = new Float32Array([3, 255]);
    const b = new Float32Array([5, 0]);
    expect(quantizer.binaryQuantizeDistance(a, b)).toBe(10);

    // Identical vectors -> zero distance.
    expect(quantizer.binaryQuantizeDistance(a, a)).toBe(0);
  });

  it('scalarQuantizeDistance() dequantizes each side with its own [min, range] header before comparing (deterministic unit test)', () => {
    const index = new HNSWIndex({ dimensions: 2, metric: 'cosine', quantization: { type: 'scalar', bits: 8 } });
    const quantizer = (index as unknown as {
      quantizer: { scalarQuantizeDistance(a: Float32Array, b: Float32Array): number };
    }).quantizer;

    // encoded1 header [min=0, range=10] with codes [0, 255] -> dequantized [0, 10]
    // encoded2 header [min=0, range=10] with codes [255, 0] -> dequantized [10, 0]
    // squared-Euclidean: (0-10)^2 + (10-0)^2 = 200
    const encoded1 = new Float32Array([0, 10, 0, 255]);
    const encoded2 = new Float32Array([0, 10, 255, 0]);
    expect(quantizer.scalarQuantizeDistance(encoded1, encoded2)).toBeCloseTo(200, 3);
    expect(quantizer.scalarQuantizeDistance(encoded1, encoded1)).toBeCloseTo(0, 6);
  });

  it('binary-quantized index recall@10 is a real, non-degenerate signal post-fix (coarse smoke check — see file docstring for why the end-to-end recall delta vs. pre-fix is NOT asserted here: measured ranges overlap)', async () => {
    const recall = await recallAtK({
      dim: DIM,
      n: N,
      numClusters: NUM_CLUSTERS,
      numQueries: NUM_QUERIES,
      k: K,
      quantization: { type: 'binary' },
    });
    // eslint-disable-next-line no-console
    console.log(`[dream-cycle] binary-quantized recall@10 = ${recall.toFixed(3)}`);
    // Deliberately loose: true chance level here is ~k/n = 10/1500 = 0.0067.
    // Both the measured pre-fix (0.067-0.083) and post-fix (0.073-0.103)
    // ranges clear this by 10x+, so this is a non-crash/non-degenerate
    // smoke check, not a claim that the fix measurably improved recall in
    // this benchmark (it did not, cleanly — see file docstring).
    expect(recall).toBeGreaterThan(0.03);
  });

  it('getCompressionRatio() is unaffected by the distance-dispatch fix', () => {
    const scalarIndex = new HNSWIndex({
      dimensions: DIM,
      metric: 'cosine',
      quantization: { type: 'scalar', bits: 8 },
    });
    expect(
      (scalarIndex as unknown as { quantizer: { getCompressionRatio(): number } }).quantizer.getCompressionRatio(),
    ).toBe(4);

    const binaryIndex = new HNSWIndex({
      dimensions: DIM,
      metric: 'cosine',
      quantization: { type: 'binary' },
    });
    expect(
      (binaryIndex as unknown as { quantizer: { getCompressionRatio(): number } }).quantizer.getCompressionRatio(),
    ).toBe(32);
  });
});
