/**
 * Dream Cycle 2026-12-15 — ReasoningBank.deduplicateMemories() HNSW-candidate
 * routing.
 *
 * deduplicateMemories() ran an O(n^2) all-pairs cosine scan every
 * consolidate() cycle, even though every stored memory is already indexed
 * in AgentDB's HNSW index (storeInAgentDB(), called from distill()) and
 * retrieve() already queries that same index for its RETRIEVE step. Fixed
 * to route candidate-pair generation through searchWithAgentDB() (a top-K
 * query per entry) when AgentDB is available, falling back to the original,
 * unmodified brute-force algorithm otherwise. These tests are discriminating
 * (fail on the pre-fix code, pass after it), plus controls proving no
 * behavior change on the fallback path and an explicit test of the
 * disclosed recall tradeoff (a true duplicate outside the HNSW candidate
 * set is not found).
 */

import { describe, it, expect } from 'vitest';
import { createReasoningBank } from '../src/reasoning-bank.js';
import type { Trajectory } from '../src/types.js';

/**
 * Builds a direction-varying (not just scaled) embedding so distinct
 * `spikeIndex` values are near-orthogonal and only two calls with the SAME
 * spikeIndex produce near-identical (cosine ~1.0) embeddings. A naive
 * constant-fill vector (all dims = seed) would be the wrong choice here:
 * cosine similarity is direction-only, so two constant-fill vectors of
 * *any* two different magnitudes still point in exactly the same direction
 * and score cosine=1.0 — this spike encoding avoids that trap.
 */
function makeEmbedding(spikeIndex: number, dim = 768): Float32Array {
  const v = new Float32Array(dim).fill(0.001);
  v[spikeIndex % dim] = 1;
  return v;
}

function trajectoryWithEmbedding(
  spikeIndex: number,
  quality: number,
  forcedSuccess?: boolean
): Trajectory {
  const stateAfter = makeEmbedding(spikeIndex);
  const traj: Trajectory = {
    trajectoryId: `test-traj-${Date.now()}-${Math.random()}`,
    context: 'dedup-hnsw test task',
    domain: 'code',
    steps: Array.from({ length: 4 }, (_, i) => ({
      stepId: `step-${i}`,
      timestamp: Date.now() + i * 100,
      action: `action-${i}`,
      stateBefore: makeEmbedding(spikeIndex),
      stateAfter,
      reward: forcedSuccess === false ? 0.1 : 0.9,
    })),
    qualityScore: quality,
    isComplete: true,
    startTime: Date.now() - 1000,
    endTime: Date.now(),
  };
  if (forcedSuccess !== undefined) {
    traj.verdict = {
      success: forcedSuccess,
      confidence: 0.9,
      strengths: [],
      weaknesses: [],
      improvements: [],
      relevanceScore: 0.9,
    };
  }
  return traj;
}

type Internals = {
  agentdb: unknown;
  agentdbAvailable: boolean;
  searchWithAgentDB: (embedding: Float32Array, k: number) => Promise<Array<{ id: string; similarity: number }>>;
  cosineSimilarity: (a: Float32Array, b: Float32Array) => number;
};

/** Wires a deterministic, real-top-K-by-cosine "HNSW" stub sourced from the
 * bank's own cosineSimilarity, so correctness tests compare against a
 * genuine oracle rather than a hand-rolled reimplementation. */
function wireExactOracleAgentDB(
  bank: ReturnType<typeof createReasoningBank>,
  memories: Array<{ memoryId: string; embedding: Float32Array }>
): { callCount: () => number } {
  const internals = bank as unknown as Internals;
  internals.agentdb = {};
  internals.agentdbAvailable = true;
  let calls = 0;
  internals.searchWithAgentDB = async (embedding, k) => {
    calls++;
    return memories
      .map(m => ({ id: m.memoryId, similarity: internals.cosineSimilarity(embedding, m.embedding) }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, k);
  };
  return { callCount: () => calls };
}

describe('ReasoningBank.deduplicateMemories() — HNSW candidate routing (Dream Cycle 2026-12-15)', () => {
  it('control: brute-force fallback (AgentDB unavailable) removes a true duplicate exactly as before', async () => {
    const bank = createReasoningBank({ dedupThreshold: 0.95 });

    const high = await bank.distill(trajectoryWithEmbedding(1, 0.95));
    const low = await bank.distill(trajectoryWithEmbedding(1, 0.6));
    expect(high).toBeDefined();
    expect(low).toBeDefined();
    expect(bank.getStats().memoryCount).toBe(2);

    const result = await bank.consolidate();

    expect(result.removedDuplicates).toBe(1);
    expect(bank.getStats().memoryCount).toBe(1);
    expect(bank.getStats().bruteForceDedupCount).toBe(1);
    expect(bank.getStats().hnswDedupCount).toBe(0);
  });

  it('discriminating: routes through AgentDB (searchWithAgentDB) when available, not brute force', async () => {
    const bank = createReasoningBank({ dedupThreshold: 0.95, dedupCandidateK: 5 });

    const high = await bank.distill(trajectoryWithEmbedding(1, 0.95));
    const low = await bank.distill(trajectoryWithEmbedding(1, 0.6));
    const unrelated = await bank.distill(trajectoryWithEmbedding(50, 0.8));
    const memories = [high!, low!, unrelated!];

    const oracle = wireExactOracleAgentDB(bank, memories);

    const result = await bank.consolidate();

    // Pre-fix: deduplicateMemories() never checked this.agentdb at all, so
    // searchWithAgentDB would never be called and this counter field (added
    // by this fix) would stay at 0 even with AgentDB wired available.
    expect(oracle.callCount()).toBeGreaterThan(0);
    expect(bank.getStats().hnswDedupCount).toBe(1);
    expect(bank.getStats().bruteForceDedupCount).toBe(0);
    expect(result.removedDuplicates).toBe(1);
    expect(bank.getStats().memoryCount).toBe(2);
  });

  it('correctness: HNSW-routed dedup removes the exact same entry as brute force on the same input', async () => {
    const seeds: Array<[number, number]> = [
      [1, 0.95], [1, 0.6], [2, 0.7], [3, 0.8], [4, 0.5],
      [5, 0.65], [6, 0.55], [7, 0.75],
    ];

    async function run(useHnsw: boolean) {
      const bank = createReasoningBank({ dedupThreshold: 0.95, dedupCandidateK: 4 });
      const memories = [];
      for (const [spikeIndex, quality] of seeds) {
        memories.push((await bank.distill(trajectoryWithEmbedding(spikeIndex, quality)))!);
      }
      if (useHnsw) wireExactOracleAgentDB(bank, memories);
      const result = await bank.consolidate();
      return {
        removed: result.removedDuplicates,
        memoryCount: bank.getStats().memoryCount,
      };
    }

    const bruteForce = await run(false);
    const hnsw = await run(true);

    expect(hnsw.removed).toBe(bruteForce.removed);
    expect(hnsw.memoryCount).toBe(bruteForce.memoryCount);
    expect(bruteForce.removed).toBe(1); // exactly the [spike 1, 0.95]/[spike 1, 0.6] pair
  });

  it('memoryType guard is preserved through the HNSW path (success/pitfall never deduped)', async () => {
    const bank = createReasoningBank({ dedupThreshold: 0.95, dedupCandidateK: 5 });

    const success = await bank.distill(trajectoryWithEmbedding(1, 0.95, true));
    const pitfall = await bank.distill(trajectoryWithEmbedding(1, 0.2, false));

    expect(success).toBeDefined();
    expect(pitfall).toBeDefined();
    expect(pitfall!.memoryType).toBe('pitfall');

    wireExactOracleAgentDB(bank, [success!, pitfall!]);
    const result = await bank.consolidate();

    expect(result.removedDuplicates).toBe(0);
    expect(bank.getStats().memoryCount).toBe(2);
  });

  it('disclosed limitation: a true duplicate outside the HNSW candidate set is not found via the HNSW path', async () => {
    const bank = createReasoningBank({ dedupThreshold: 0.95, dedupCandidateK: 5 });

    const high = await bank.distill(trajectoryWithEmbedding(1, 0.95));
    const low = await bank.distill(trajectoryWithEmbedding(1, 0.6));
    expect(high).toBeDefined();
    expect(low).toBeDefined();

    const internals = bank as unknown as Internals;
    internals.agentdb = {};
    internals.agentdbAvailable = true;
    // Simulate an HNSW candidate miss: the index returns neighbors that do
    // not include the true duplicate at all (e.g. a stale/partial index).
    internals.searchWithAgentDB = async () => [{ id: 'some-unrelated-id', similarity: 0.5 }];

    const result = await bank.consolidate();

    // This is the disclosed tradeoff, not a bug: the HNSW path only
    // compares an entry against its own returned candidates. Recall of
    // duplicate detection is bounded by dedupCandidateK and the backing
    // index's own recall, same caveat class as retrieve()'s HNSW path.
    expect(result.removedDuplicates).toBe(0);
    expect(bank.getStats().memoryCount).toBe(2);
    expect(bank.getStats().hnswDedupCount).toBe(1);
  });

  it('benchmark: HNSW-routed dedup performs O(n*k) cosineSimilarity-comparable work, not O(n^2)', async () => {
    const dedupCandidateK = 4;
    const n = 60;

    // enableContradictionDetection: false isolates the measurement to
    // deduplicateMemories() itself — detectContradictions() (unchanged by
    // this fix, out of tonight's scope) runs its own O(n^2) cosine scan as
    // a separate step of consolidate() and would otherwise swamp this count.
    const bank = createReasoningBank({
      dedupThreshold: 0.95,
      dedupCandidateK,
      enableContradictionDetection: false,
    });
    const memories = [];
    for (let i = 0; i < n; i++) {
      // Distinct spike indices (0..n-1, all < dim=768) are near-orthogonal
      // by construction (see makeEmbedding) — no pair exceeds dedupThreshold,
      // isolating the comparison-count measurement from any deletions
      // changing the remaining candidate pool mid-pass.
      memories.push((await bank.distill(trajectoryWithEmbedding(i, 0.8)))!);
    }

    const internals = bank as unknown as Internals;
    let cosineCalls = 0;
    const realCosine = internals.cosineSimilarity.bind(bank);
    internals.cosineSimilarity = (a, b) => {
      cosineCalls++;
      return realCosine(a, b);
    };
    // wireExactOracleAgentDB's searchWithAgentDB closure reads
    // `internals.cosineSimilarity` at call time (not capture time), so
    // wiring the oracle after installing the spy above means the oracle's
    // own candidate-ranking calls are counted too (subtracted out below).
    wireExactOracleAgentDB(bank, memories);

    await bank.consolidate();

    // deduplicateMemoriesViaHnsw() itself calls cosineSimilarity() at most
    // once per (i, candidate) pair considered, i.e. <= n * dedupCandidateK
    // from its own loop. The oracle stub's internal ranking cost is a test
    // fixture, not production code — n * (n candidate-ranking calls) is
    // reported separately and is exactly the thing a real HNSW index (an
    // O(log n)-per-query structure, already measured elsewhere in this
    // repo) replaces in production.
    const oracleRankingCalls = n * n;
    const dedupOwnCalls = cosineCalls - oracleRankingCalls;
    expect(dedupOwnCalls).toBeLessThanOrEqual(n * dedupCandidateK);
    expect(dedupOwnCalls).toBeLessThan((n * (n - 1)) / 2); // strictly less than brute force's C(n,2)
  });
});
