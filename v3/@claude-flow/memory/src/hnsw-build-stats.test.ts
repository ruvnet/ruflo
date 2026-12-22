/**
 * `HNSWIndex.getStats().buildTime` must report the duration of the last
 * actual index build, not wall-clock time elapsed since `buildStartTime`
 * was last set (recomputed on every `getStats()` call, so it grows
 * unboundedly with process uptime once a build has happened — or, if
 * `rebuild()` was never called, since `buildStartTime`'s 0 default,
 * meaning it equals raw process uptime from the very first call).
 *
 * Disclosed 2026-12-02, reconfirmed open 2026-12-07 (dream-cycle). Fixed
 * here by caching the duration once at the end of `rebuild()`, mirroring
 * the already-correct pattern in `agentdb-hnsw-adapter.ts`'s `buildTime`.
 */
import { describe, it, expect } from 'vitest';
import { HNSWIndex } from './hnsw-index.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function vec(dim: number, seed: number): Float32Array {
  const out = new Float32Array(dim);
  let s = seed || 1;
  for (let i = 0; i < dim; i++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    out[i] = ((s | 0) / 2 ** 31);
  }
  return out;
}

describe('HNSWIndex.getStats().buildTime', () => {
  it('[discriminating] does not grow with elapsed wall-clock time when no rebuild has ever run', async () => {
    const index = new HNSWIndex({ dimensions: 8, maxElements: 100 });
    const first = index.getStats().buildTime;
    await sleep(60);
    const second = index.getStats().buildTime;
    // Bug: buildStartTime defaults to 0, so getStats() returns raw
    // performance.now() each call — second - first ~= the sleep duration.
    expect(second - first).toBeLessThan(20);
  });

  it('[discriminating] stays constant across repeated calls after a rebuild, instead of growing with time since the rebuild finished', async () => {
    const index = new HNSWIndex({ dimensions: 8, maxElements: 100 });
    await index.rebuild([
      { id: 'a', vector: vec(8, 1) },
      { id: 'b', vector: vec(8, 2) },
      { id: 'c', vector: vec(8, 3) },
    ]);
    const rightAfter = index.getStats().buildTime;
    await sleep(60);
    const afterDelay = index.getStats().buildTime;
    // Bug: getStats() recomputes performance.now() - buildStartTime on
    // every call, so afterDelay would be ~60ms larger than rightAfter.
    expect(afterDelay).toBeCloseTo(rightAfter, 0);
  });

  it('[discriminating] matches the buildTime reported by the index:rebuilt event, even after a delay', async () => {
    const index = new HNSWIndex({ dimensions: 8, maxElements: 100 });
    let emittedBuildTime = -1;
    index.once('index:rebuilt', (payload: { buildTime: number }) => {
      emittedBuildTime = payload.buildTime;
    });
    await index.rebuild([
      { id: 'a', vector: vec(8, 1) },
      { id: 'b', vector: vec(8, 2) },
    ]);
    await sleep(60);
    const stats = index.getStats();
    expect(emittedBuildTime).toBeGreaterThanOrEqual(0);
    expect(stats.buildTime).toBeCloseTo(emittedBuildTime, 0);
  });

  it('[discriminating] clear() resets buildTime to 0', () => {
    const index = new HNSWIndex({ dimensions: 8, maxElements: 100 });
    index.clear();
    expect(index.getStats().buildTime).toBe(0);
  });

  it('[control] search results are unaffected by this fix (telemetry-only change)', async () => {
    const index = new HNSWIndex({ dimensions: 8, maxElements: 100, metric: 'cosine' });
    const target = vec(8, 42);
    await index.addPoint('target', target);
    await index.addPoint('other-1', vec(8, 7));
    await index.addPoint('other-2', vec(8, 13));
    const results = await index.search(target, 1);
    expect(results[0]?.id).toBe('target');
  });
});
