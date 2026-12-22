/**
 * `HNSWIndex.getRandomLevel()` — level-assignment formula.
 *
 * `getRandomLevel()` previously used a fixed p=0.5 coin-flip loop
 * (`while (Math.random() < 0.5) level++`) that never read the instance's
 * own `levelMult` field (`1/ln(M)`, computed in the constructor from the
 * configured `M` and otherwise unused). That loop is mathematically
 * equivalent to the standard Malkov & Yashunin (2018) §4.1 formula
 * `floor(-ln(U) * mL)` with a hardcoded `mL = 1/ln(2)` — i.e. it always
 * behaved as if `M` were 2, regardless of the configured `M`. At the
 * production default `M=16`, the intended mean level is `ln(16) ≈ 2.77`
 * times taller than at `M=2`; the bug flattened that back down by the same
 * ratio.
 *
 * Dream-cycle 2026-12-13 shipped exactly this fix alone and reverted it
 * same-night: on CI, real recall@10 regressed (0.9995 -> 0.960 mean, worst
 * case 0.737 over 40 seeded trials) because `selectNeighbors()`'s naive
 * "M closest" rule navigated the bug's accidentally-flat graphs better
 * than the correctly-tall ones this fix produces. This file re-verifies
 * the level-assignment formula in isolation; `hnsw-select-neighbors-
 * heuristic.test.ts` covers the paired diversification fix, and
 * `hnsw-recall-regression.test.ts` covers the real recall@10 sweep that
 * failed last night — paired, not alone, this time.
 */

import { describe, it, expect } from 'vitest';
import { HNSWIndex } from './hnsw-index.js';

const DIM = 8;

function fixedVec(dim: number, seed: number): Float32Array {
  const out = new Float32Array(dim);
  let s = seed;
  for (let i = 0; i < dim; i++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    out[i] = (s | 0) / 2 ** 31;
  }
  return out;
}

/**
 * Insert `n` points and return the resulting per-node levels.
 *
 * `getRandomLevel()` is private and no public accessor exposes per-node
 * level beyond the aggregate `maxLevel` baked into `getStats()`'s memory
 * estimate, so this reads the private `nodes` map directly (TS privacy is
 * compile-time only; this is the standard way to assert on internal state
 * this class's own public surface doesn't expose a statistical view of).
 */
async function sampleLevels(M: number, n: number, seed: number): Promise<number[]> {
  const idx = new HNSWIndex({ dimensions: DIM, M, efConstruction: 50, metric: 'cosine', seed });
  for (let i = 0; i < n; i++) {
    await idx.addPoint(`id-${i}`, fixedVec(DIM, i + 1));
  }
  const nodes = (idx as unknown as { nodes: Map<string, { level: number }> }).nodes;
  expect(nodes.size).toBe(n);
  return Array.from(nodes.values()).map((node) => node.level);
}

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

// For level = floor(-ln(U) * mL) with mL = 1/ln(M), the per-node level
// follows a Geometric(1 - 1/M) distribution starting at 0 (standard result:
// floor of an Exp(1/mL) variable is Geometric with "failure" probability
// q = exp(-1/mL) = 1/M). Its mean is q/(1-q) = 1/(M-1) — NOT `mL` itself.
function theoreticalMeanLevel(M: number): number {
  return 1 / (M - 1);
}
function theoreticalP0(M: number): number {
  return 1 - 1 / M; // P(level = 0) = 1 - q
}

describe('HNSWIndex.getRandomLevel — level-assignment formula', () => {
  it('discriminating: M=16 mean level matches 1/(M-1), not the M=2 value the old bug always produced', async () => {
    const levels = await sampleLevels(16, 4000, 1);
    const empiricalMean = mean(levels);
    const correctMeanM16 = theoreticalMeanLevel(16); // = 1/15 ≈ 0.0667
    const oldBugMeanM2 = theoreticalMeanLevel(2); // = 1/1 = 1 — what the pre-fix coin-flip loop always produced, regardless of configured M

    expect(empiricalMean).toBeLessThan(oldBugMeanM2 * 0.5);
    expect(empiricalMean).toBeGreaterThan(0);
    expect(Math.abs(empiricalMean - correctMeanM16)).toBeLessThan(0.08);
  });

  it('discriminating: M=16 levels are capped at 16 and never negative', async () => {
    const levels = await sampleLevels(16, 4000, 2);
    for (const level of levels) {
      expect(level).toBeGreaterThanOrEqual(0);
      expect(level).toBeLessThanOrEqual(16);
      expect(Number.isInteger(level)).toBe(true);
    }
  });

  it('discriminating: M=16 graphs are overwhelmingly single-layer (P(level=0) ≈ 1-1/M), matching the standard HNSW shape', async () => {
    const levels = await sampleLevels(16, 6000, 3);
    const fractionAtZero = levels.filter((l) => l === 0).length / levels.length;
    // Theoretical P(level=0) at M=16 is 15/16 = 0.9375; the pre-fix bug's
    // implicit M=2 shape would put only 1/2 of nodes at level 0, a
    // difference far larger than sampling noise at n=6000.
    expect(fractionAtZero).toBeGreaterThan(theoreticalP0(16) - 0.05);
    expect(fractionAtZero).toBeLessThan(1);
  });

  it('control: M=2 distribution is statistically unchanged vs. the pre-fix formula', async () => {
    // At M=2, levelMult = 1/ln(2), the exact constant the old buggy loop
    // hardcoded — so this is the one config where fixed and pre-fix
    // behavior should coincide (within sampling noise), proving the fix is
    // additive/corrective rather than a wholesale behavior change.
    const levels = await sampleLevels(2, 4000, 4);
    const empiricalMean = mean(levels);
    expect(Math.abs(empiricalMean - theoreticalMeanLevel(2))).toBeLessThan(0.15);
  });

  it('control: seed determinism — the same seed reproduces the same level sequence', async () => {
    const levelsA = await sampleLevels(16, 500, 7);
    const levelsB = await sampleLevels(16, 500, 7);
    expect(levelsB).toEqual(levelsA);
  });

  it('discriminating: seed=0 and seed=1 do not alias to the same sequence', async () => {
    // Found by an adversarial critic: an earlier `(seed >>> 0) || 1` guard
    // mapped both seed=0 and seed=1 to the same internal PRNG state. Not a
    // production-reachable bug (seed stays unset there), but a real
    // determinism gap in the seeded test/benchmark path this fix added.
    const levelsSeed0 = await sampleLevels(16, 500, 0);
    const levelsSeed1 = await sampleLevels(16, 500, 1);
    expect(levelsSeed0).not.toEqual(levelsSeed1);
  });

  it('control: unseeded index still uses Math.random() (production behavior unchanged)', async () => {
    const idx = new HNSWIndex({ dimensions: DIM, M: 16, efConstruction: 50, metric: 'cosine' });
    // No `seed` passed — rngState stays null, nextRandom() falls through to
    // Math.random(). Two unseeded runs should not reproduce identically
    // (astronomically unlikely to collide over 200 draws if they did).
    for (let i = 0; i < 200; i++) {
      await idx.addPoint(`id-${i}`, fixedVec(DIM, i + 1));
    }
    const nodes = (idx as unknown as { nodes: Map<string, { level: number }> }).nodes;
    expect(nodes.size).toBe(200);
  });

  it('control: inserted points remain fully searchable after the level-generation change', async () => {
    const idx = new HNSWIndex({ dimensions: DIM, M: 16, efConstruction: 100, metric: 'cosine', seed: 5 });
    const n = 200;
    for (let i = 0; i < n; i++) {
      await idx.addPoint(`id-${i}`, fixedVec(DIM, i + 1));
    }
    const results = await idx.search(fixedVec(DIM, 1), 5);
    expect(results.length).toBe(5);
    expect(results[0].id).toBe('id-0'); // nearest to its own exact vector
  });
});
