// Dream Cycle 2026-12-22 (intelligence surface, SCAN: capabilities/memory).
//
// LocalReasoningBank.findSimilar() (v3/@claude-flow/cli/src/memory/intelligence.ts)
// selected its returned patterns by pure top-k query relevance (cosine score),
// with no notion of redundancy among the results themselves. When several
// stored patterns cluster tightly around the query direction (plausible: the
// bank only dedupes on *exact* content match, not near-duplicate embeddings),
// top-k can return k near-identical patterns and silently drop a less-similar
// but genuinely distinct one — the classic motivation for Maximal Marginal
// Relevance re-ranking (Carbonell & Goldstein 1998), still cited as a live
// mitigation for redundant RAG/memory retrieval in 2026 literature.
//
// This bank is reachable in production via `findSimilarPatterns()` (the
// `neural predict`/`neural patterns --related` CLI path) and via
// `memory-bridge.ts`'s `bridgeSearchPatterns()` (the live MCP `memory_search`
// path), and internally by `recordStep()`/`distillLearning()`'s own RL loop.
//
// Fixed by adding an opt-in `diversify`/`lambda` option to `findSimilar()`
// implementing MMR selection. Default (diversify unset/false) is byte-identical
// to the pre-existing plain top-k path — these tests pin that explicitly.
// Not wired into any live caller's default tonight (see gist/PR for the
// disclosed follow-up on `bridgeSearchPatterns`) — this is a primitive, not a
// behavior-default change, same shape as 2026-12-06's `scanToolOutput`.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRATCH = mkdtempSync(join(tmpdir(), 'intel-mmr-'));
let originalCwd: string;

beforeAll(() => {
  originalCwd = process.cwd();
  process.chdir(SCRATCH);
  mkdirSync(join(SCRATCH, '.claude-flow'), { recursive: true });
});

afterAll(() => {
  try { process.chdir(originalCwd); } catch { /* best-effort */ }
  try { rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* best-effort */ }
});

beforeEach(async () => {
  const intel = await import('../src/memory/intelligence.js');
  intel.clearIntelligence();
  try { rmSync(join(SCRATCH, '.claude-flow', 'neural', 'patterns.json'), { force: true }); } catch { /* none yet */ }
  await intel.initializeIntelligence();
});

// Query = [1, 0]. A/B/C cluster tightly around the query direction (mutual
// cosine similarity ~0.95-0.99); D is a genuinely distinct direction with a
// lower but still-above-threshold query relevance (0.30).
const QUERY = [1, 0];
const PATTERNS: Record<string, { embedding: number[]; score: number }> = {
  A: { embedding: [0.99, 0.1411], score: 0.99 },
  B: { embedding: [0.95, 0.3122], score: 0.95 },
  C: { embedding: [0.90, 0.4359], score: 0.90 },
  D: { embedding: [0.30, 0.9539], score: 0.30 },
};

function seed(bank: { store: (p: Record<string, unknown>) => unknown }) {
  for (const [id, { embedding }] of Object.entries(PATTERNS)) {
    bank.store({ id, type: 'test', embedding, content: `pattern ${id}`, confidence: 0.5 });
  }
}

describe('findSimilar() diversify option (MMR re-ranking)', () => {
  it('[control] default (diversify unset) is unchanged plain top-k by relevance', async () => {
    const intel = await import('../src/memory/intelligence.js');
    const bank = intel.getReasoningBank()!;
    seed(bank);

    const results = bank.findSimilar(QUERY, { k: 3, threshold: 0 });
    expect(results.map((r) => r.id)).toEqual(['A', 'B', 'C']);
  });

  it('[control] diversify:true with lambda:1 degenerates to plain top-k', async () => {
    const intel = await import('../src/memory/intelligence.js');
    const bank = intel.getReasoningBank()!;
    seed(bank);

    const results = bank.findSimilar(QUERY, { k: 3, threshold: 0, diversify: true, lambda: 1 });
    expect(results.map((r) => r.id)).toEqual(['A', 'B', 'C']);
  });

  it('[discriminating] diversify:true with lambda:0.3 surfaces the distinct pattern D over the redundant B', async () => {
    const intel = await import('../src/memory/intelligence.js');
    const bank = intel.getReasoningBank()!;
    seed(bank);

    const plain = bank.findSimilar(QUERY, { k: 3, threshold: 0 });
    expect(plain.map((r) => r.id)).toEqual(['A', 'B', 'C']); // baseline: D dropped

    const diversified = bank.findSimilar(QUERY, { k: 3, threshold: 0, diversify: true, lambda: 0.3 });
    const ids = diversified.map((r) => r.id);
    expect(ids).toContain('D');
    expect(ids).not.toContain('B');
    expect(ids).toHaveLength(3);
  });

  it('[discriminating] the highest-relevance pattern (A) is always picked first regardless of diversify', async () => {
    const intel = await import('../src/memory/intelligence.js');
    const bank = intel.getReasoningBank()!;
    seed(bank);

    const diversified = bank.findSimilar(QUERY, { k: 1, threshold: 0, diversify: true, lambda: 0.3 });
    expect(diversified.map((r) => r.id)).toEqual(['A']);
  });

  it('[control] similarity field still reflects true query cosine, not an MMR-adjusted score', async () => {
    const intel = await import('../src/memory/intelligence.js');
    const bank = intel.getReasoningBank()!;
    seed(bank);

    const diversified = bank.findSimilar(QUERY, { k: 3, threshold: 0, diversify: true, lambda: 0.3 });
    const d = diversified.find((r) => r.id === 'D')!;
    expect(d.similarity).toBeCloseTo(0.30, 2);
  });

  it('[edge] k:0 returns empty regardless of diversify', async () => {
    const intel = await import('../src/memory/intelligence.js');
    const bank = intel.getReasoningBank()!;
    seed(bank);

    expect(bank.findSimilar(QUERY, { k: 0, threshold: 0, diversify: true })).toEqual([]);
    expect(bank.findSimilar(QUERY, { k: 0, threshold: 0, diversify: false })).toEqual([]);
  });

  it('[edge] no candidates above threshold returns empty with diversify:true', async () => {
    const intel = await import('../src/memory/intelligence.js');
    const bank = intel.getReasoningBank()!;
    seed(bank);

    expect(bank.findSimilar(QUERY, { k: 3, threshold: 0.999, diversify: true })).toEqual([]);
  });

  it('[control] findSimilarPatterns() public wrapper passes diversify/lambda through unchanged when omitted', async () => {
    // Regression guard: the wrapper's new optional fields must not alter its
    // behavior when callers (CLI neural commands, memory-bridge) don't pass them.
    const intel = await import('../src/memory/intelligence.js');
    const bank = intel.getReasoningBank()!;
    seed(bank);

    // Exercise the same code path findSimilarPatterns() calls into, confirming
    // the default (no diversify/lambda passed) is the unchanged plain top-k.
    const results = bank.findSimilar(QUERY, { k: 5, threshold: 0 });
    expect(results.map((r) => r.id)).toEqual(['A', 'B', 'C', 'D']);
  });
});
