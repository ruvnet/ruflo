/**
 * #5538: bridgeStorePattern ignored LocalReasoningBank.flushToDisk()'s result
 * (#4880 made it return false on a failed write), so agentdb_pattern-store
 * acknowledged a pattern that was only held in memory.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'ruflo-pattern-flush-5538-'));
const db = new Database(join(root, 'memory.db'));

vi.mock('../src/memory/memory-initializer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/memory/memory-initializer.js')>();
  return { ...actual, generateEmbedding: vi.fn(async () => ({ embedding: [1, 0, 0], dimensions: 3, model: 'mock', backend: 'mock' as const })) };
});

function bank(flushOk: boolean) {
  const list: unknown[] = [];
  return {
    flushes: 0,
    store(p: unknown) { list.push(p); return true; },
    findSimilar() { return []; },
    getAll() { return list; },
    flushToDisk() { this.flushes++; return flushOk; },
    getFlushState() { return { dirty: !flushOk, lastFlushError: flushOk ? null : 'ENOSPC', lastFlushAt: null }; },
  };
}

afterAll(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

describe('#5538 pattern store reports a failed save', () => {
  for (const flushOk of [false, true]) {
    it(`flush ${flushOk ? 'succeeds' : 'fails'}`, async () => {
      const { __setMemoryBridgeRegistryForTests, bridgeStorePattern } = await import('../src/memory/memory-bridge.js');
      const b = bank(flushOk);
      __setMemoryBridgeRegistryForTests({ getAgentDB: () => ({ database: db, embedder: null }), get: (n: string) => (n === 'reasoningBank' ? b : null) });

      const r = await bridgeStorePattern({ pattern: 'example', type: 'general', confidence: 0.8 });
      expect(b.flushes).toBe(1);
      expect(b.getAll()).toHaveLength(1); // kept in memory either way
      expect(r?.controller).toBe('reasoningBank');
      expect(r?.patternId).toBeTruthy();
      if (flushOk) {
        expect(r?.success).toBe(true);
        expect(r?.persisted).toBeUndefined();
      } else {
        expect(r?.success).toBe(false);
        expect(r?.persisted).toBe(false);
        expect(r?.error).toMatch(/not saved to disk: ENOSPC/);
      }

      const { agentdbTools } = await import('../src/mcp-tools/agentdb-tools.js');
      const tool = agentdbTools.find((t: { name: string }) => t.name === 'agentdb_pattern-store')!;
      const out = await tool.handler({ pattern: 'example two' }) as Record<string, unknown>;
      expect(out.success).toBe(flushOk);
      if (!flushOk) {
        expect(out.persisted).toBe(false);
        expect(out.patternId).toBeTruthy();
      }
      expect(b.flushes).toBe(2); // one save attempt per store, no retry
    });
  }
});
