/**
 * MoE Router — DeepSeek-style auxiliary-loss-free (bias-only) load balancing
 * (arXiv:2408.15664), Dream Cycle 2026-12-27.
 *
 * MoERouter.updateExpertWeights() already folds a Switch-Transformer-style
 * load-balance gradient into the same REINFORCE reward-gradient buffer
 * (gradb2) that drives weight updates -- functionally correct (see
 * moe-router-load-balance.test.ts) but structurally couples the balance
 * signal to the reward gradient, the exact interference DeepSeek-V3's
 * bias-only balancing (adopted since by Qwen3/Llama4/Kimi K2) was designed
 * to eliminate: a per-expert additive bias, updated by sign(error) from
 * observed load alone (no gradient), that steers top-k *selection* only --
 * the gate weight/score a selected expert receives is still the model's own
 * unbiased probability.
 *
 * These tests are discriminating against the pre-change source: with
 * config.biasBalancing unset/false, MoERouterConfig has no such field, so
 * every assertion below that depends on it would fail to compile/behave;
 * against the fix, biasBalancing:true measurably redistributes selection
 * away from an artificially-dominant pair of experts within a handful of
 * calls, while biasBalancing left at its default keeps every pre-existing
 * test in moe-router-load-balance.test.ts byte-identical (see that file's
 * unchanged 11/11 pass as the companion control for "default path is
 * untouched").
 */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MoERouter, INPUT_DIM, NUM_EXPERTS } from '../src/moe-router.js';

function fixedEmbedding(): Float32Array {
  const arr = new Float32Array(INPUT_DIM);
  arr.fill(0.01);
  return arr;
}

// Force a large, deterministic logit gap so repeated route() calls on the
// same fixed input pick the same top-2 experts every time until bias (or a
// genuine weight update) overcomes it. +10/-10 gives a softmax gap large
// enough (ratio ~e^20) that the ~0.1-magnitude residual contribution from
// the (randomly Xavier-initialized) W1/W2 matmul is negligible by comparison.
function forceSkewedPair(router: MoERouter, favored: [number, number]): void {
  const b2 = (router as unknown as { b2: Float32Array }).b2;
  b2.fill(-10);
  b2[favored[0]] = 10;
  b2[favored[1]] = 10;
}

describe('MoERouter bias-only load balancing (biasBalancing)', () => {
  it('default (unset) leaves maxAbsExpertBias at 0 and never influences selection', () => {
    const router = new MoERouter({ enableNoise: false, topK: 2, autoSaveInterval: 0 });
    const input = fixedEmbedding();
    for (let i = 0; i < 20; i++) router.route(input);
    expect(router.getStats().maxAbsExpertBias).toBe(0);
    expect(router.getStats().biasBalancing).toBe(0);
  });

  it('redistributes selection away from an artificially-dominant pair (discriminating)', () => {
    const baseline = new MoERouter({ enableNoise: false, topK: 2, autoSaveInterval: 0 });
    const candidate = new MoERouter({
      enableNoise: false,
      topK: 2,
      biasBalancing: true,
      biasUpdateRate: 0.05,
      autoSaveInterval: 0,
    });
    forceSkewedPair(baseline, [0, 1]);
    forceSkewedPair(candidate, [0, 1]);

    const input = fixedEmbedding();
    const N = 50;
    const baselineSelected = new Set<number>();
    const candidateSelected = new Set<number>();

    // Sanity: both start on the forced pair before any bias accumulates.
    const firstBaseline = baseline.route(input);
    const firstCandidate = candidate.route(input);
    expect(new Set(firstBaseline.experts.map((e) => e.index))).toEqual(new Set([0, 1]));
    expect(new Set(firstCandidate.experts.map((e) => e.index))).toEqual(new Set([0, 1]));
    firstBaseline.experts.forEach((e) => baselineSelected.add(e.index));
    firstCandidate.experts.forEach((e) => candidateSelected.add(e.index));

    for (let i = 1; i < N; i++) {
      baseline.route(input).experts.forEach((e) => baselineSelected.add(e.index));
      candidate.route(input).experts.forEach((e) => candidateSelected.add(e.index));
    }

    // Baseline has no mechanism for selection to move: with a fixed input,
    // fixed weights (no updateExpertWeights() call in this test), and noise
    // disabled, the forced pair wins every single call.
    expect(baselineSelected).toEqual(new Set([0, 1]));

    // Candidate: the decoupled bias must eventually out-weigh the forced
    // logit gap for at least one other expert.
    expect(candidateSelected.size).toBeGreaterThan(2);

    // Measurable system-level effect using the router's own existing
    // instrumentation (not a new metric invented for this test).
    const baselineGini = baseline.getLoadBalance().giniCoefficient;
    const candidateGini = candidate.getLoadBalance().giniCoefficient;
    expect(candidateGini).toBeLessThan(baselineGini);
  });

  it('skips the gradient-based auxiliary loss term when biasBalancing is on (no double-balancing)', () => {
    const router = new MoERouter({
      enableNoise: false,
      topK: 1,
      loadBalanceCoef: 1.0, // amplified, matches the existing gradient-wiring test's magnitude
      biasBalancing: true,
      biasUpdateRate: 0, // isolate: no bias drift competing with the assertion below
      learningRate: 0.1,
      autoSaveInterval: 0,
    });
    const input = fixedEmbedding();
    let last = router.route(input);
    for (let i = 0; i < 9; i++) last = router.route(input);
    const dominantExpert = last.experts[0].index;
    const probsBefore = Array.from(last.allScores);

    // Same construction as moe-router-load-balance.test.ts's "reward=0 ...
    // changes gate output" test, which proves the opposite result when
    // biasBalancing is false. Here, with it true, reward=0 must be a true
    // no-op on weights -- the aux loss term is skipped, and the REINFORCE
    // term is fully zeroed by clampedReward=0, so nothing updates them.
    router.updateExpertWeights(dominantExpert, 0);
    const after = router.route(input);
    expect(Array.from(after.allScores)).toEqual(probsBefore);
  });

  it('getStats() reports biasBalancing=1 and a nonzero maxAbsExpertBias once active', () => {
    const router = new MoERouter({
      enableNoise: false,
      topK: 2,
      biasBalancing: true,
      biasUpdateRate: 0.05,
      autoSaveInterval: 0,
    });
    forceSkewedPair(router, [3, 4]);
    const input = fixedEmbedding();
    for (let i = 0; i < 10; i++) router.route(input);
    const stats = router.getStats();
    expect(stats.biasBalancing).toBe(1);
    expect(stats.maxAbsExpertBias as number).toBeGreaterThan(0);
  });

  it('resetWeights() clears expertBias back to zero', () => {
    const router = new MoERouter({
      enableNoise: false,
      topK: 2,
      biasBalancing: true,
      biasUpdateRate: 0.05,
      autoSaveInterval: 0,
    });
    forceSkewedPair(router, [0, 1]);
    const input = fixedEmbedding();
    for (let i = 0; i < 10; i++) router.route(input);
    expect(router.getStats().maxAbsExpertBias as number).toBeGreaterThan(0);
    router.resetWeights();
    expect(router.getStats().maxAbsExpertBias).toBe(0);
  });

  describe('save/load persistence', () => {
    let tmpDir: string;

    afterEach(() => {
      if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
    });

    it('round-trips expertBias across save/load', async () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'moe-router-bias-persist-'));
      const weightsPath = join(tmpDir, 'weights.json');

      const router = new MoERouter({
        enableNoise: false,
        topK: 2,
        biasBalancing: true,
        biasUpdateRate: 0.05,
        weightsPath,
        autoSaveInterval: 0,
      });
      forceSkewedPair(router, [0, 1]);
      const input = fixedEmbedding();
      for (let i = 0; i < 10; i++) router.route(input);
      const biasBeforeSave = router.getStats().maxAbsExpertBias as number;
      expect(biasBeforeSave).toBeGreaterThan(0);

      expect(await router.saveWeights()).toBe(true);

      const reloaded = new MoERouter({ enableNoise: false, topK: 2, weightsPath, autoSaveInterval: 0 });
      expect(await reloaded.loadWeights()).toBe(true);
      expect(reloaded.getStats().maxAbsExpertBias as number).toBeCloseTo(biasBeforeSave, 5);
    });

    it('loading a pre-existing model file saved without expertBias defaults it to all-zero, not a crash', async () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'moe-router-bias-oldformat-'));
      const weightsPath = join(tmpDir, 'weights.json');

      // Save with the CURRENT router (writes expertBias), then strip the
      // field to simulate a file written before biasBalancing existed --
      // exactly the shape of every model file saved by every prior
      // Dream Cycle night on this surface.
      const writer = new MoERouter({ enableNoise: false, topK: 2, weightsPath, autoSaveInterval: 0 });
      await writer.saveWeights();
      const raw = JSON.parse(require('node:fs').readFileSync(weightsPath, 'utf-8'));
      delete raw.stats.expertBias;
      require('node:fs').writeFileSync(weightsPath, JSON.stringify(raw, null, 2));

      const reloaded = new MoERouter({
        enableNoise: false,
        topK: 2,
        biasBalancing: true,
        weightsPath,
        autoSaveInterval: 0,
      });
      expect(await reloaded.loadWeights()).toBe(true);
      expect(reloaded.getStats().maxAbsExpertBias).toBe(0);
    });
  });
});
