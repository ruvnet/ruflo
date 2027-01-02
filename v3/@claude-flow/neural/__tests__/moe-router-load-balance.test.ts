/**
 * MoE Router — load-balance auxiliary-loss gradient tests
 *
 * MoERouter.route() computes a Switch-Transformer-style load-balance loss
 * (computeLoadBalanceLoss()) on every call and returns it in RoutingResult,
 * but updateExpertWeights() — the only method that mutates the gating
 * network's weights — never read loadBalanceLoss/loadBalanceCoef anywhere
 * in its REINFORCE gradient computation. The regularizer the module's own
 * header claims ("Load balancing with auxiliary loss") had zero actual
 * effect on training.
 *
 * These tests are discriminating: against the pre-fix source, a call to
 * updateExpertWeights(expert, 0) is a pure no-op (reward=0 zeroes the
 * REINFORCE gradient entirely, and no other gradient source existed), so
 * output logits/probabilities for a fixed input are byte-identical before
 * and after. Against the fix, the load-balance term supplies a nonzero
 * gradient even at reward=0, moving weights away from an over-represented
 * expert.
 *
 * Review round 2 additions (caught real gaps in round 1): a temperature
 * derivative the analytic gradient omitted (exact only at temperature=1),
 * and a pre-existing loadWeights() bug — totalRoutings was never persisted
 * and got reconstructed as sum(routingCounts), which only equals the real
 * call count when topK===1 — that silently corrupts this fix's fractions
 * after any save/load cycle at the default topK=2.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MoERouter, INPUT_DIM, NUM_EXPERTS } from '../src/moe-router.js';

// Fixed, deterministic embedding — small uniform magnitude keeps initial
// logits near zero (softmax near-uniform), which keeps the discriminating
// expert's probability safely away from the 0/1 boundary regardless of the
// specific (random) Xavier initialization drawn for a given test run.
function fixedEmbedding(): Float32Array {
  const arr = new Float32Array(INPUT_DIM);
  arr.fill(0.01);
  return arr;
}

describe('MoERouter load-balance gradient wiring', () => {
  it('reward=0 update on a skewed routing history changes gate output (was a no-op)', () => {
    const router = new MoERouter({
      enableNoise: false, // deterministic forward pass across repeated route() calls
      topK: 1,
      loadBalanceCoef: 1.0, // amplified for a clearly measurable effect
      learningRate: 0.1,
      autoSaveInterval: 0, // no disk writes from this test
    });

    const input = fixedEmbedding();

    // Warm up: repeatedly route the SAME fixed input with noise disabled.
    // Since weights are unchanged across these calls (no update yet), the
    // same top-1 expert is selected deterministically every time, building
    // a maximally skewed routingCounts history toward that one expert.
    let last = router.route(input);
    for (let i = 0; i < 9; i++) {
      last = router.route(input);
    }
    const dominantExpert = last.experts[0].index;
    const probsBefore = Array.from(last.allScores);

    // Sanity: the load-balance loss the (pre-existing) computation produces
    // is genuinely nonzero once history is skewed — confirms the discarded
    // value itself was real, not a red herring.
    expect(last.loadBalanceLoss).toBeGreaterThan(0);

    // Reward=0: the REINFORCE term contributes nothing (clampedReward=0
    // zeroes every entry of the reward-based gradient before the balance
    // term is added). Any change below is attributable to the load-balance
    // gradient alone.
    router.updateExpertWeights(dominantExpert, 0);

    // Re-route the identical input (noise still disabled) — any difference
    // in output proves the reward=0 update had a real effect.
    const after = router.route(input);
    const probsAfter = Array.from(after.allScores);

    expect(probsAfter).not.toEqual(probsBefore);
    // Directional check matching the Switch-Transformer intuition: weight
    // is pushed away from the historically over-represented expert.
    expect(probsAfter[dominantExpert]).toBeLessThan(probsBefore[dominantExpert]);
  });

  it('loadBalanceCoef=0 (explicit opt-out) keeps reward=0 update a true no-op', () => {
    const router = new MoERouter({
      enableNoise: false,
      topK: 1,
      loadBalanceCoef: 0,
      learningRate: 0.1,
      autoSaveInterval: 0,
    });

    const input = fixedEmbedding();
    let last = router.route(input);
    for (let i = 0; i < 9; i++) {
      last = router.route(input);
    }
    const dominantExpert = last.experts[0].index;
    const probsBefore = Array.from(last.allScores);

    expect(last.loadBalanceLoss).toBe(0); // coef=0 => computeLoadBalanceLoss() scales to 0

    router.updateExpertWeights(dominantExpert, 0);

    const after = router.route(input);
    expect(Array.from(after.allScores)).toEqual(probsBefore);
  });

  it('a genuine reward signal still dominates the update (additive, not replaced)', () => {
    const router = new MoERouter({
      enableNoise: false,
      topK: 1,
      loadBalanceCoef: 0.01, // default magnitude
      learningRate: 0.1,
      autoSaveInterval: 0,
    });

    const input = fixedEmbedding();
    const first = router.route(input);
    const chosen = first.experts[0].index;

    // Strong positive reward for the chosen expert should still increase
    // its own probability on a repeat route(), not be swamped by the
    // (default-magnitude) balance term pulling the opposite direction.
    router.updateExpertWeights(chosen, 1);
    const after = router.route(input);

    expect(after.allScores[chosen]).toBeGreaterThan(first.allScores[chosen]);
  });

  it('routing result shape is correct at default topK=2', () => {
    const router = new MoERouter({ enableNoise: false, topK: 2, autoSaveInterval: 0 });
    const input = fixedEmbedding();
    for (let i = 0; i < 5; i++) router.route(input);
    const result = router.route(input);
    expect(result.allScores).toHaveLength(NUM_EXPERTS);
    expect(result.experts).toHaveLength(2);
    expect(result.loadBalanceLoss).toBeGreaterThanOrEqual(0);
  });

  describe('save/load persistence', () => {
    let tmpDir: string;

    afterEach(() => {
      if (tmpDir && existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
    });

    it('round-trips the real totalRoutings, not sum(routingCounts) (topK=2 default)', async () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'moe-router-persist-'));
      const weightsPath = join(tmpDir, 'weights.json');

      const router = new MoERouter({ enableNoise: false, topK: 2, weightsPath, autoSaveInterval: 0 });
      const input = fixedEmbedding();
      for (let i = 0; i < 5; i++) router.route(input);

      // topK=2: 5 calls increment routingCounts by 2 each (sum=10) but
      // totalRoutings by exactly 1 each (=5) -- a discriminating pair.
      const beforeSave = router.getLoadBalance();
      expect(beforeSave.totalRoutings).toBe(5);
      const countSum = Object.values(beforeSave.routingCounts).reduce((a, b) => a + b, 0);
      expect(countSum).toBe(10);

      expect(await router.saveWeights()).toBe(true);

      const reloaded = new MoERouter({ enableNoise: false, topK: 2, weightsPath, autoSaveInterval: 0 });
      expect(await reloaded.loadWeights()).toBe(true);

      // Before the fix, loadWeights() reconstructed totalRoutings as
      // sum(routingCounts)=10 instead of the real 5.
      expect(reloaded.getLoadBalance().totalRoutings).toBe(5);
    });

    it('reload preserves the load-balance loss magnitude (was silently halved by the totalRoutings bug)', async () => {
      tmpDir = mkdtempSync(join(tmpdir(), 'moe-router-persist-'));
      const weightsPath = join(tmpDir, 'weights.json');

      const router = new MoERouter({ enableNoise: false, topK: 2, weightsPath, autoSaveInterval: 0 });
      const input = fixedEmbedding();
      for (let i = 0; i < 5; i++) router.route(input);
      const beforeLoss = router.route(input).loadBalanceLoss;

      expect(await router.saveWeights()).toBe(true);

      const reloaded = new MoERouter({ enableNoise: false, topK: 2, weightsPath, autoSaveInterval: 0 });
      await reloaded.loadWeights();
      const afterLoss = reloaded.route(input).loadBalanceLoss;

      // Before the fix: reconstructed totalRoutings=10 (should be 5) halved
      // every fraction, and thus halved this loss, on the very next route().
      expect(afterLoss).toBeCloseTo(beforeLoss, 5);
    });
  });

  it('balance gradient still pushes the correct direction at a non-default temperature', () => {
    // The analytic gradient's 1/temperature factor only matters when
    // temperature !== 1 (the default). This is the same reward=0 /
    // skewed-history construction as the primary test above, just at
    // temperature=2 -- discriminating against the version of the fix that
    // omitted the 1/T term only insofar as it proves the corrected term
    // still produces the intended, correctly-signed effect (the omitted
    // constant-factor bug wouldn't flip the sign, only the magnitude, so
    // this is a real but coarser check than the primary no-op/effect test).
    const router = new MoERouter({
      enableNoise: false,
      topK: 1,
      temperature: 2,
      loadBalanceCoef: 1.0,
      learningRate: 0.1,
      autoSaveInterval: 0,
    });

    const input = fixedEmbedding();
    let last = router.route(input);
    for (let i = 0; i < 9; i++) {
      last = router.route(input);
    }
    const dominantExpert = last.experts[0].index;
    const probBefore = last.allScores[dominantExpert];

    router.updateExpertWeights(dominantExpert, 0);
    const after = router.route(input);

    expect(after.allScores[dominantExpert]).toBeLessThan(probBefore);
  });
});

describe('computeLoadBalanceLoss() uses the mean router probability (#4381)', () => {
  // L = N * coef * sum_i f_i * P_i, with f_i and P_i both averaged over the
  // route() calls made before the current one.
  function expectedLoss(history: { scores: number[]; picked: number[] }[], coef: number): number {
    let loss = 0;
    for (let i = 0; i < NUM_EXPERTS; i++) {
      const f = history.filter((h) => h.picked.includes(i)).length / history.length;
      const p = history.reduce((s, h) => s + h.scores[i], 0) / history.length;
      loss += f * p;
    }
    return NUM_EXPERTS * coef * loss;
  }
  const alternating = () => {
    const arr = new Float32Array(INPUT_DIM);
    for (let i = 0; i < INPUT_DIM; i++) arr[i] = i % 2 === 0 ? 1 : -1;
    return arr;
  };

  it('matches the hand-computed value over a mixed history at topK=2', () => {
    const coef = 1.0;
    const router = new MoERouter({ enableNoise: false, topK: 2, loadBalanceCoef: coef, autoSaveInterval: 0 });
    const inputs = [fixedEmbedding(), alternating(), fixedEmbedding(), alternating(), alternating()];
    const history: { scores: number[]; picked: number[] }[] = [];
    for (const input of inputs) {
      const r = router.route(input);
      if (history.length > 0) {
        expect(r.loadBalanceLoss).toBeCloseTo(expectedLoss(history, coef), 5);
      } else {
        expect(r.loadBalanceLoss).toBe(0);
      }
      history.push({ scores: r.allScores, picked: r.experts.map((e) => e.index) });
    }
  });

  it('is not driven by the current call: one divergent query leaves the loss at the historical value', () => {
    const coef = 1.0;
    const router = new MoERouter({ enableNoise: false, topK: 1, loadBalanceCoef: coef, autoSaveInterval: 0 });
    let warm = router.route(fixedEmbedding());
    for (let i = 0; i < 9; i++) warm = router.route(fixedEmbedding());
    const dominant = warm.experts[0].index;

    const divergent = router.route(alternating());
    // Every prior call picked `dominant` with the same probabilities, so
    // f_dominant = 1 and P_dominant = warm's probability for it.
    expect(divergent.loadBalanceLoss).toBeCloseTo(NUM_EXPERTS * coef * warm.allScores[dominant], 5);
    // Guard against a vacuous pass: the latest call's probability differs.
    expect(Math.abs(divergent.allScores[dominant] - warm.allScores[dominant])).toBeGreaterThan(1e-3);
  });

  it('resetStats() clears the probability history', () => {
    const router = new MoERouter({ enableNoise: false, topK: 1, loadBalanceCoef: 1, autoSaveInterval: 0 });
    for (let i = 0; i < 3; i++) router.route(fixedEmbedding());
    router.resetStats();
    const afterReset = router.route(alternating());
    expect(afterReset.loadBalanceLoss).toBe(0);
    // The next loss must only see the post-reset call, not the 3 earlier ones.
    const next = router.route(fixedEmbedding());
    expect(next.loadBalanceLoss).toBeCloseTo(
      expectedLoss([{ scores: afterReset.allScores, picked: afterReset.experts.map((e) => e.index) }], 1), 6);
  });

  it('persists the probability history across save/load', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moe-router-probsums-'));
    try {
      const weightsPath = join(dir, 'weights.json');
      const router = new MoERouter({ enableNoise: false, topK: 2, weightsPath, autoSaveInterval: 0 });
      for (const input of [fixedEmbedding(), alternating(), alternating()]) router.route(input);
      expect(await router.saveWeights()).toBe(true);
      const expected = router.route(fixedEmbedding()).loadBalanceLoss;

      const reloaded = new MoERouter({ enableNoise: false, topK: 2, weightsPath, autoSaveInterval: 0 });
      expect(await reloaded.loadWeights()).toBe(true);
      expect(reloaded.route(fixedEmbedding()).loadBalanceLoss).toBeCloseTo(expected, 6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('getLoadBalance() uses sum(routingCounts), not totalRoutings (Dream Cycle 2027-01-02)', () => {
  // Injects an exact routingCounts/totalRoutings pair via the real
  // save/load file format (reusing a legitimately-saved model's weight
  // matrices, hand-editing only `stats`) so the discriminating cases below
  // don't depend on guessing which experts a random Xavier init would route
  // fixed inputs to.
  async function routerWithStats(
    dir: string,
    routingCounts: number[],
    totalRoutings: number
  ): Promise<MoERouter> {
    const weightsPath = join(dir, 'weights.json');
    const seed = new MoERouter({ enableNoise: false, topK: 2, weightsPath, autoSaveInterval: 0 });
    seed.route(fixedEmbedding()); // only to produce a valid, loadable weights file
    await seed.saveWeights();

    const model = JSON.parse(readFileSync(weightsPath, 'utf-8'));
    model.stats.routingCounts = routingCounts;
    model.stats.totalRoutings = totalRoutings;
    writeFileSync(weightsPath, JSON.stringify(model));

    const router = new MoERouter({ enableNoise: false, topK: 2, weightsPath, autoSaveInterval: 0 });
    expect(await router.loadWeights()).toBe(true);
    return router;
  }

  let dir: string;
  afterEach(() => {
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  it('reports gini=0 and cv=0 for a perfectly balanced topK=2 history (was ~1.125 / 1.0)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'moe-router-gini-'));
    // 8 experts, topK=2: a real 40-call history where every expert was
    // picked exactly 10 times is perfectly balanced, but sum(routingCounts)
    // = 80 = 2 * totalRoutings (40). Pre-fix, both computeGiniCoefficient()
    // and the coefficient-of-variation calc divided by totalRoutings (40)
    // instead of sum(routingCounts) (80), reporting "almost maximally
    // imbalanced" for what is actually a perfectly balanced router.
    const router = await routerWithStats(dir, new Array(NUM_EXPERTS).fill(10), 40);
    const balance = router.getLoadBalance();

    expect(balance.giniCoefficient).toBeCloseTo(0, 6);
    expect(balance.coefficientOfVariation).toBeCloseTo(0, 6);
    const utilSum = Object.values(balance.utilization).reduce((a, b) => a + b, 0);
    expect(utilSum).toBeCloseTo(1, 6); // was ~2 (topK) pre-fix
    // totalRoutings itself is untouched by this fix -- still the real count.
    expect(balance.totalRoutings).toBe(40);
  });

  it('stays within the valid [0,1] Gini range for a fully skewed topK=2 history (pre-fix: 2.875, >1)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'moe-router-gini-'));
    // All 80 routing events landed on expert 0 -- maximal imbalance for n=8,
    // whose discrete-Gini ceiling is (n-1)/n = 7/8 = 0.875, not 1. Pre-fix
    // (dividing by totalRoutings=40 instead of sum(routingCounts)=80) this
    // read (2*640 - 9*40)/(8*40) = 920/320 = 2.875 -- over 3x the
    // mathematically valid maximum for n=8.
    const skewed = new Array(NUM_EXPERTS).fill(0);
    skewed[0] = 80;
    const router = await routerWithStats(dir, skewed, 40);
    const balance = router.getLoadBalance();

    // Float32Array storage (routingCounts) loses precision past ~7 digits;
    // 6 decimal places is well outside that noise floor.
    expect(balance.giniCoefficient).toBeCloseTo(7 / 8, 6);
    expect(balance.giniCoefficient).toBeLessThanOrEqual(1);
    const utilSum = Object.values(balance.utilization).reduce((a, b) => a + b, 0);
    expect(utilSum).toBeCloseTo(1, 6);
  });

  it('topK=1 is a byte-identical control: sum(routingCounts) === totalRoutings already', async () => {
    dir = mkdtempSync(join(tmpdir(), 'moe-router-gini-'));
    // topK=1: each of 5 calls increments exactly one expert's count and
    // totalRoutings by 1, so sum(routingCounts) === totalRoutings already --
    // old and new formulas must agree exactly, pre- and post-fix alike.
    const counts = [2, 1, 1, 1, 0, 0, 0, 0]; // sums to 5
    const router = await routerWithStats(dir, counts, 5);
    const balance = router.getLoadBalance();

    // Hand-computed Gini for sorted [0,0,0,0,1,1,1,2], sum=5, n=8:
    // weightedSum = 1*0+2*0+3*0+4*0+5*1+6*1+7*1+8*2 = 5+6+7+16 = 34
    // gini = (2*34 - 9*5) / (8*5) = (68-45)/40 = 23/40 = 0.575
    expect(balance.giniCoefficient).toBeCloseTo(0.575, 6);
    const utilSum = Object.values(balance.utilization).reduce((a, b) => a + b, 0);
    expect(utilSum).toBeCloseTo(1, 6);
  });
});
