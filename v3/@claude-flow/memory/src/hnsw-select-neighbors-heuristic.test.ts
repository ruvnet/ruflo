/**
 * `HNSWIndex`'s neighbor-selection rule during insertion/pruning.
 *
 * Previously `selectNeighbors()`/`pruneConnections()` both used plain
 * "M closest" selection. The original HNSW paper (Malkov & Yashunin 2018,
 * Algorithm 4, SELECT-NEIGHBORS-HEURISTIC) instead keeps a candidate only
 * if no already-selected neighbor is closer to it than the base point is
 * — this is what keeps long-range "highway" edges in the graph instead of
 * clustering every node's connections in one direction, and is what
 * hnswlib's reference implementation (`getNeighborsByHeuristic2`) does.
 *
 * Dream-cycle 2026-12-13 found this gap was accidentally load-bearing: a
 * separate, also-real `getRandomLevel()` bug happened to produce flatter
 * (M=2-shaped) graphs that this repo's naive selection navigated better
 * than the correctly-tall M=16 graphs the level-assignment fix alone
 * produces. Fixing `getRandomLevel()` without this heuristic regressed
 * real recall@10 (see `hnsw-recall-regression.test.ts`); this file tests
 * the heuristic itself, in isolation, via direct construction of
 * candidate sets where the two rules disagree.
 */

import { describe, it, expect } from 'vitest';
import { HNSWIndex } from './hnsw-index.js';

type Candidate = { id: string; distance: number };

// `selectByHeuristic` is private; TS privacy is compile-time only, and this
// is the established pattern in this file's siblings for asserting on
// internal selection logic with no public accessor.
function heuristic(idx: HNSWIndex, candidates: Candidate[], M: number): Candidate[] {
  return (
    idx as unknown as {
      selectByHeuristic(c: Candidate[], m: number): Candidate[];
    }
  ).selectByHeuristic(candidates, M);
}

async function buildIndexWithPoints(points: Record<string, [number, number]>): Promise<HNSWIndex> {
  const idx = new HNSWIndex({ dimensions: 2, M: 16, efConstruction: 50, metric: 'euclidean' });
  for (const [id, [x, y]] of Object.entries(points)) {
    await idx.addPoint(id, new Float32Array([x, y]));
  }
  return idx;
}

describe('HNSWIndex selectByHeuristic — diversification-aware neighbor selection', () => {
  it('discriminating: rejects a near-colinear redundant candidate in favor of a diverse one, unlike naive M-closest', async () => {
    // Query at the origin. A and B are nearly colinear (both ~along +x);
    // C is in an orthogonal direction, slightly farther than B.
    // Naive M=2-closest (sorted by distance): {A, B} (10.000 < 10.547 < 10.600).
    // Heuristic: A selected first; B is occluded (closer to A than to the
    // query: dist(B,A)=1.118 < dist(B,query)=10.547) -> discarded; C is not
    // occluded by A (dist(C,A)=14.57 > dist(C,query)=10.6) -> selected.
    const idx = await buildIndexWithPoints({
      A: [10, 0],
      B: [10.5, 1],
      C: [0, 10.6],
    });

    const candidates: Candidate[] = [
      { id: 'A', distance: 10 },
      { id: 'B', distance: Math.sqrt(10.5 ** 2 + 1 ** 2) },
      { id: 'C', distance: 10.6 },
    ];

    const naiveMClosest = candidates
      .slice()
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 2)
      .map((c) => c.id)
      .sort();
    expect(naiveMClosest).toEqual(['A', 'B']); // sanity check on the fixture itself

    const selected = heuristic(idx, candidates, 2)
      .map((c) => c.id)
      .sort();
    expect(selected).toEqual(['A', 'C']);
  });

  it('discriminating: keepPrunedConnections tops up an under-filled diversification pass from the closest discards', async () => {
    // Three exactly colinear candidates: after A is selected, both B and C
    // are occluded by A (diversification alone would select only {A}, 1 <
    // M=2) — the top-up pass fills the remaining slot from the closest
    // discard (B), not left under-filled.
    const idx = await buildIndexWithPoints({
      A: [10, 0],
      B: [10.3, 0],
      C: [10.6, 0],
    });
    const candidates: Candidate[] = [
      { id: 'A', distance: 10 },
      { id: 'B', distance: 10.3 },
      { id: 'C', distance: 10.6 },
    ];

    const selected = heuristic(idx, candidates, 2);
    expect(selected.map((c) => c.id).sort()).toEqual(['A', 'B']);
    expect(selected.length).toBe(2);
  });

  it('control: when candidates.length <= M, the heuristic is skipped and everything is kept (matches hnswlib)', async () => {
    const idx = await buildIndexWithPoints({ A: [1, 0], B: [0, 1] });
    const candidates: Candidate[] = [
      { id: 'B', distance: 1 },
      { id: 'A', distance: 1 },
    ];
    const selected = heuristic(idx, candidates, 5);
    expect(selected.length).toBe(2);
    expect(selected.map((c) => c.id).sort()).toEqual(['A', 'B']);
  });

  it('control: result size never exceeds M even with many diverse candidates', async () => {
    const points: Record<string, [number, number]> = {};
    const candidates: Candidate[] = [];
    const n = 12;
    for (let i = 0; i < n; i++) {
      const angle = (2 * Math.PI * i) / n;
      const x = 10 * Math.cos(angle);
      const y = 10 * Math.sin(angle);
      points[`p${i}`] = [x, y];
      candidates.push({ id: `p${i}`, distance: 10 });
    }
    const idx = await buildIndexWithPoints(points);
    const selected = heuristic(idx, candidates, 4);
    expect(selected.length).toBe(4);
    expect(new Set(selected.map((c) => c.id)).size).toBe(4); // no duplicates
  });
});
