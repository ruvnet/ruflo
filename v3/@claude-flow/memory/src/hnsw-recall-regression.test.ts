/**
 * HNSWIndex real recall@10 — decisive regression guard (paired fix).
 *
 * Dream-cycle 2026-12-13 shipped `getRandomLevel()`'s level-assignment fix
 * ALONE and reverted it same-night: CI's full suite caught real recall@10
 * regressing under the correctly-tall M=16 graphs the fix produces, because
 * `selectNeighbors()`'s naive "M closest" rule (no diversification) only
 * navigated the bug's accidentally-flat graphs well, not correct ones. A
 * 40-trial sweep there found mean recall@10 0.9995 -> 0.960, worst case
 * 0.737 over 40/40 seeded (level-assignment-only) trials.
 *
 * This file re-runs that same methodology against tonight's paired fix
 * (corrected `getRandomLevel()` + diversification-aware `selectNeighbors()`/
 * `pruneConnections()`, see `hnsw-select-neighbors-heuristic.test.ts`) as an
 * ongoing CI regression guard, at a smaller trial/corpus size than the
 * one-off decisive sweep in the evaluation receipt (full N=1500/40-trial
 * numbers are in the PR body, not re-run here on every CI invocation).
 * Corpus and queries are fixed across trials (xorshift32 seeds 42/1337,
 * matching `hnsw-quantization.test.ts`); only the index's own level
 * assignment varies per trial, via the `seed` config this patch adds —
 * isolating exactly the dimension that caused last night's regression.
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

function buildClusteredCorpus(n: number, dim: number, numClusters: number, seed: number): Float32Array[] {
  const rand = xorshift32(seed);
  const centers: Float32Array[] = [];
  for (let c = 0; c < numClusters; c++) {
    const center = new Float32Array(dim);
    for (let d = 0; d < dim; d++) center[d] = (rand() - 0.5) * 20;
    centers.push(center);
  }
  const vectors: Float32Array[] = [];
  for (let i = 0; i < n; i++) {
    const center = centers[i % numClusters];
    const v = new Float32Array(dim);
    for (let d = 0; d < dim; d++) v[d] = center[d] + (rand() - 0.5) * 1.5;
    vectors.push(v);
  }
  return vectors;
}

function bruteForceTopK(query: Float32Array, corpus: Float32Array[], ids: string[], k: number): Set<string> {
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

async function recallAtKWithSeed(levelSeed: number, dim: number, n: number, numClusters: number, numQueries: number, k: number): Promise<number> {
  const corpus = buildClusteredCorpus(n, dim, numClusters, 42);
  const ids = corpus.map((_, i) => `v-${i}`);

  const index = new HNSWIndex({ dimensions: dim, metric: 'euclidean', M: 16, efConstruction: 100, seed: levelSeed });
  for (let i = 0; i < corpus.length; i++) {
    await index.addPoint(ids[i], corpus[i]);
  }

  const rand = xorshift32(1337);
  let totalRecall = 0;
  for (let q = 0; q < numQueries; q++) {
    const queryIdx = Math.floor(rand() * n);
    const query = corpus[queryIdx];
    const groundTruth = bruteForceTopK(query, corpus, ids, k);
    const results = await index.search(query, k, 200);
    const returned = new Set(results.map((r) => r.id));
    let hits = 0;
    for (const id of returned) if (groundTruth.has(id)) hits++;
    totalRecall += hits / k;
  }
  return totalRecall / numQueries;
}

describe('HNSWIndex real recall@10 — paired getRandomLevel()+selectNeighbors() fix (dream-cycle 2026-12-13/18)', () => {
  it(
    'discriminating: mean and worst-case recall@10 stay well above the 0.85 floor across 20 seeded level-assignment trials at M=16',
    async () => {
      const DIM = 32;
      const N = 800;
      const NUM_CLUSTERS = 8;
      const NUM_QUERIES = 20;
      const K = 10;
      const TRIALS = 20;

      const recalls: number[] = [];
      for (let t = 1; t <= TRIALS; t++) {
        recalls.push(await recallAtKWithSeed(t, DIM, N, NUM_CLUSTERS, NUM_QUERIES, K));
      }
      const mean = recalls.reduce((a, b) => a + b, 0) / recalls.length;
      const worst = Math.min(...recalls);
      const belowFloor = recalls.filter((r) => r <= 0.85).length;

      // eslint-disable-next-line no-console
      console.log(
        `[dream-cycle] paired-fix recall@10 sweep: mean=${mean.toFixed(4)} worst=${worst.toFixed(4)} belowFloor=${belowFloor}/${TRIALS}`
      );

      // This is the exact assertion shape 2026-12-13's unpaired fix failed
      // (4/40 trials <= 0.85, worst case 0.737). The paired fix must clear
      // it at this (smaller) trial count with zero exceptions.
      expect(belowFloor).toBe(0);
      expect(worst).toBeGreaterThan(0.85);
      expect(mean).toBeGreaterThan(0.95);
    },
    30000
  );
});
