/**
 * MoERouter — getLoadBalance() normalization at topK > 1 (Issue #5715)
 *
 * Each route() call increments routingCounts for topK experts but increments
 * totalRoutings by 1. getLoadBalance() divided by totalRoutings, so at the
 * default topK=2 utilization summed to 2 instead of 1, the coefficient of
 * variation used the wrong mean, and computeGiniCoefficient() mixed a
 * sum(routingCounts) numerator with a totalRoutings denominator, reporting
 * Gini > 1 for a maximally skewed history.
 */

import { describe, it, expect } from 'vitest';
import { MoERouter, INPUT_DIM, NUM_EXPERTS } from '../src/moe-router.js';

function fixedEmbedding(): Float32Array {
  const arr = new Float32Array(INPUT_DIM);
  arr.fill(0.01);
  return arr;
}

function forceSkewedPair(router: MoERouter, favored: [number, number]): void {
  const b2 = (router as unknown as { b2: Float32Array }).b2;
  b2.fill(-10);
  b2[favored[0]] = 10;
  b2[favored[1]] = 10;
}

describe('MoERouter getLoadBalance normalization (topK > 1)', () => {
  it('default topK=2 skewed pair reports Gini <= 1 and utilization summing to 1', () => {
    const router = new MoERouter({ enableNoise: false, topK: 2, autoSaveInterval: 0 });
    forceSkewedPair(router, [0, 1]);
    const input = fixedEmbedding();
    for (let i = 0; i < 5; i++) router.route(input);

    const stats = router.getLoadBalance();
    expect(stats.totalRoutings).toBe(5);
    const countSum = Object.values(stats.routingCounts).reduce((a, b) => a + b, 0);
    expect(countSum).toBe(10);

    // Before fix: utilization was 1 for each of the two selected experts
    // (sum = 2) and Gini was 21/8 = 2.625.
    const utilizationValues = Object.values(stats.utilization);
    expect(utilizationValues.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 8);
    for (const u of utilizationValues) {
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThanOrEqual(1);
    }
    expect(stats.utilization.coder).toBeCloseTo(0.5, 8);
    expect(stats.utilization.tester).toBeCloseTo(0.5, 8);
    expect(stats.utilization.reviewer).toBe(0);

    // Two equal experts at 5/10 of all assignments among 8: G = 0.75.
    expect(stats.giniCoefficient).toBeCloseTo(0.75, 8);
    expect(stats.giniCoefficient).toBeLessThanOrEqual(1);
    expect(router.getStats().giniCoefficient).toBeCloseTo(0.75, 8);
  });

  it('topK=8 balanced routing reports ~0 Gini, CV, and uniform 1/8 utilization', () => {
    const router = new MoERouter({ enableNoise: false, topK: NUM_EXPERTS, autoSaveInterval: 0 });
    const input = fixedEmbedding();
    for (let i = 0; i < 3; i++) router.route(input);

    const stats = router.getLoadBalance();
    expect(stats.totalRoutings).toBe(3);
    const countSum = Object.values(stats.routingCounts).reduce((a, b) => a + b, 0);
    expect(countSum).toBe(3 * NUM_EXPERTS);
    for (const u of Object.values(stats.utilization)) {
      expect(u).toBeCloseTo(1 / NUM_EXPERTS, 8);
    }
    expect(stats.giniCoefficient).toBeCloseTo(0, 8);
    expect(stats.coefficientOfVariation).toBeCloseTo(0, 8);
  });

  it('topK=1 behavior is unchanged (utilization sums to 1, Gini over totalRoutings)', () => {
    const router = new MoERouter({ enableNoise: false, topK: 1, autoSaveInterval: 0 });
    forceSkewedPair(router, [0, 1]);
    const input = fixedEmbedding();
    for (let i = 0; i < 5; i++) router.route(input);

    const stats = router.getLoadBalance();
    expect(stats.totalRoutings).toBe(5);
    const utilizationValues = Object.values(stats.utilization);
    expect(utilizationValues.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 8);
    const countSum = Object.values(stats.routingCounts).reduce((a, b) => a + b, 0);
    expect(countSum).toBe(5);
    // All 5 selections on one of the eight experts: G = (n-1)/n = 0.875.
    expect(stats.giniCoefficient).toBeCloseTo((NUM_EXPERTS - 1) / NUM_EXPERTS, 8);
  });

  it('no routings returns zeroed stats without NaN', () => {
    const router = new MoERouter({ enableNoise: false, topK: 2, autoSaveInterval: 0 });
    const stats = router.getLoadBalance();
    expect(stats.totalRoutings).toBe(0);
    expect(stats.giniCoefficient).toBe(0);
    expect(stats.coefficientOfVariation).toBe(0);
    for (const u of Object.values(stats.utilization)) expect(u).toBe(0);
  });
});
