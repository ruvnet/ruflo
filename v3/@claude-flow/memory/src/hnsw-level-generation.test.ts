/**
 * `HNSWIndex.getRandomLevel()` — level-assignment formula.
 *
 * `getRandomLevel()` previously used a fixed p=0.5 coin-flip loop
 * (`while (Math.random() < 0.5) level++`) that never read the instance's
 * own `levelMult` field (`1/ln(M)`, computed in the constructor from the
 * configured `M` and otherwise unused). That loop is mathematically
 * equivalent to the standard Malkov & Yashunin (2016) §4.1 formula
 * `floor(-ln(U) * mL)` with a hardcoded `mL = 1/ln(2)` — i.e. it always
 * behaved as if `M` were 2, regardless of the configured `M`. At the
 * production default `M=16`, the intended mean level is `ln(16) ≈ 2.77`
 * times taller than at `M=2`; the bug flattened that back down by the same
 * ratio (`ln(16)/ln(2) = 4`, so levels averaged ~4x taller than intended
 * relative to a correctly-scaled M=16 graph — equivalently, the fix makes
 * M=16 graphs ~4x taller than the old M=2-shaped output).
 *
 * This file verifies the fixed formula reads `levelMult`, and that its
 * empirical level distribution matches the theoretical one for M=16 (where
 * the bug mattered) while remaining statistically unchanged at M=2 (the one
 * configuration where the old bug's hardcoded assumption happened to be
 * correct, used here as a control).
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
async function sampleLevels(M: number, n: number): Promise<number[]> {
  const idx = new HNSWIndex({ dimensions: DIM, M, efConstruction: 50, metric: 'cosine' });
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
    const levels = await sampleLevels(16, 4000);
    const empiricalMean = mean(levels);
    const correctMeanM16 = theoreticalMeanLevel(16); // = 1/15 ≈ 0.0667
    const oldBugMeanM2 = theoreticalMeanLevel(2); // = 1/1 = 1 — what the pre-fix coin-flip loop always produced, regardless of configured M

    expect(empiricalMean).toBeLessThan(oldBugMeanM2 * 0.5);
    expect(empiricalMean).toBeGreaterThan(0);
    expect(Math.abs(empiricalMean - correctMeanM16)).toBeLessThan(0.08);
  });

  it('discriminating: M=16 levels are capped at 16 and never negative', async () => {
    const levels = await sampleLevels(16, 4000);
    for (const level of levels) {
      expect(level).toBeGreaterThanOrEqual(0);
      expect(level).toBeLessThanOrEqual(16);
      expect(Number.isInteger(level)).toBe(true);
    }
  });

  it('discriminating: M=16 graphs are overwhelmingly single-layer (P(level=0) ≈ 1-1/M), matching the standard HNSW shape', async () => {
    const levels = await sampleLevels(16, 6000);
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
    const levels = await sampleLevels(2, 4000);
    const empiricalMean = mean(levels);
    expect(Math.abs(empiricalMean - theoreticalMeanLevel(2))).toBeLessThan(0.15);
  });

  it('control: inserted points remain fully searchable after the level-generation change', async () => {
    const idx = new HNSWIndex({ dimensions: DIM, M: 16, efConstruction: 100, metric: 'cosine' });
    const n = 200;
    for (let i = 0; i < n; i++) {
      await idx.addPoint(`id-${i}`, fixedVec(DIM, i + 1));
    }
    const results = await idx.search(fixedVec(DIM, 1), 5);
    expect(results.length).toBe(5);
    expect(results[0].id).toBe('id-0'); // nearest to its own exact vector
  });
});
