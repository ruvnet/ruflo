/**
 * `HNSWIndex.searchWithFilters()` — adaptive over-fetch escalation.
 *
 * `searchWithFilters()` over-fetches with a fixed 3x multiplier, filters,
 * then slices to k. That single pass is fine when the filter is
 * unselective, but under low selectivity it can return fewer than k
 * results even when >= k matching points exist in the index — the same
 * "fixed-multiplier post-filter under-fill" failure class dedicated vector
 * DBs (Qdrant filterable-HNSW, Milvus "Iterative Filtering", LanceDB
 * `maximum_nprobes`, Vespa selectivity-gated strategy switching) all build
 * a mitigation for. This file verifies the escalating-retry fix added to
 * close that gap, and that unselective-filter behavior is unchanged.
 */

import { describe, it, expect, vi } from 'vitest';
import { HNSWIndex } from './hnsw-index.js';

// xorshift32 — deterministic, matches the convention used by
// hnsw-persistence.test.ts in this same package.
function randomVec(dim: number, seed: number): Float32Array {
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

async function buildIndex(n: number, dim: number): Promise<HNSWIndex> {
  const idx = new HNSWIndex({ dimensions: dim, M: 8, efConstruction: 100, metric: 'cosine' });
  for (let i = 0; i < n; i++) {
    await idx.addPoint(`id-${i}`, randomVec(dim, i + 1));
  }
  return idx;
}

describe('HNSWIndex.searchWithFilters — adaptive escalation', () => {
  it('[discriminating] escalates the search call count when a selective filter under-fills the first pass', async () => {
    const idx = await buildIndex(100, 8);
    const query = randomVec(8, 999);
    const searchSpy = vi.spyOn(idx, 'search');

    // Filter matches nothing: first pass (k*3=15) can never satisfy k=5,
    // so a correct implementation must keep escalating until the fetch
    // count reaches the index size, then stop (not loop forever).
    const result = await idx.searchWithFilters(query, 5, () => false);

    expect(result).toEqual([]);
    // Fixed-3x baseline calls search() exactly once, always. The escalating
    // fix must call it more than once here since 0 matches never reaches k,
    // and must still terminate within the bounded attempt count.
    expect(searchSpy.mock.calls.length).toBeGreaterThan(1);
    expect(searchSpy.mock.calls.length).toBeLessThanOrEqual(4);
    // Last call's fetch count must be clamped to the index size, not grown
    // past it.
    const lastCallK = searchSpy.mock.calls.at(-1)![1];
    expect(lastCallK).toBeLessThanOrEqual(100);
  });

  it('[discriminating] finds more matches than a single fixed-3x pass under low filter selectivity', async () => {
    const n = 150;
    const idx = await buildIndex(n, 12);
    const query = randomVec(12, 777);
    const k = 6;
    // ~6% selectivity: ids divisible by 16 (10 of 150 ids).
    const filter = (id: string) => parseInt(id.slice(3), 10) % 16 === 0;

    // Inline replica of the pre-fix algorithm, calling the same public
    // search() API searchWithFilters() itself calls — independent of the
    // method under test, so this is a fair baseline, not circular.
    const legacyCandidates = await idx.search(query, k * 3, undefined);
    const legacyFiltered = legacyCandidates.filter((c) => filter(c.id)).slice(0, k);

    const fixedResult = await idx.searchWithFilters(query, k, filter);

    expect(fixedResult.length).toBeGreaterThan(legacyFiltered.length);
    expect(fixedResult.length).toBeLessThanOrEqual(k);
  });

  it('[discriminating] returns all matching points without hanging when total matches < k', async () => {
    const n = 60;
    const idx = await buildIndex(n, 8);
    const query = randomVec(8, 321);
    // Exactly 3 ids match; k=10 is unreachable by construction.
    const filter = (id: string) => ['id-5', 'id-25', 'id-45'].includes(id);

    const result = await idx.searchWithFilters(query, 10, filter);

    expect(result.length).toBeLessThanOrEqual(3);
    // With the whole 60-point index eventually in the candidate pool
    // (escalation is capped at nodes.size), every matching id should
    // surface.
    expect(result.length).toBe(3);
  });

  it('[discriminating] escalates a caller-pinned ef too, not just the over-fetch count', async () => {
    const n = 150;
    const idx = await buildIndex(n, 12);
    const query = randomVec(12, 555);
    const k = 6;
    const pinnedEf = 10; // deliberately smaller than k*overFetchFactor would reach
    const filter = (id: string) => parseInt(id.slice(3), 10) % 16 === 0;

    // Baseline: search() pins traversal breadth to the explicit ef, so a
    // single pass (or one that only grows the overfetch count without
    // touching ef) explores the same `pinnedEf` candidates every time.
    const legacyCandidates = await idx.search(query, k * 3, pinnedEf);
    const legacyFiltered = legacyCandidates.filter((c) => filter(c.id)).slice(0, k);

    const fixedResult = await idx.searchWithFilters(query, k, filter, pinnedEf);

    expect(fixedResult.length).toBeGreaterThan(legacyFiltered.length);
  });

  it('[control] an unselective (match-all) filter returns the same top-k as plain search()', async () => {
    const idx = await buildIndex(80, 8);
    const query = randomVec(8, 42);

    const plain = await idx.search(query, 10);
    const filtered = await idx.searchWithFilters(query, 10, () => true);

    expect(filtered).toEqual(plain);
  });

  it('[control] a single unselective-filter pass does not trigger escalation', async () => {
    const idx = await buildIndex(80, 8);
    const query = randomVec(8, 43);
    const searchSpy = vi.spyOn(idx, 'search');

    await idx.searchWithFilters(query, 10, () => true);

    expect(searchSpy.mock.calls.length).toBe(1);
  });
});
