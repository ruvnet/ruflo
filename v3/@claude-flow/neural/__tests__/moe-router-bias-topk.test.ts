import { describe, it, expect } from 'vitest';
import { MoERouter, INPUT_DIM, NUM_EXPERTS } from '../src/moe-router.js';

describe('MoERouter biasBalancing with topK > 1', () => {
  it.each([2, 3])('balances every expert (topK=%i)', (topK) => {
    const router = new MoERouter({ topK, biasBalancing: true, enableNoise: false, autoSaveInterval: 0 });
    const w = router as unknown as Record<'W1' | 'b1' | 'W2' | 'b2', Float32Array>;
    w.W1.fill(0);
    w.b1.fill(0);
    w.W2.fill(0);
    w.b2.set([2.0, 1.8, 1.0, 0.8, 0.6, 0.4, 0.2, 0]);
    const input = new Float32Array(INPUT_DIM);
    for (let i = 0; i < 20000; i++) router.route(input);
    const { routingCounts, totalRoutings } = router.getLoadBalance();
    for (const count of Object.values(routingCounts)) {
      expect(Math.abs(count / totalRoutings - topK / NUM_EXPERTS)).toBeLessThan(0.02);
    }
  });
});