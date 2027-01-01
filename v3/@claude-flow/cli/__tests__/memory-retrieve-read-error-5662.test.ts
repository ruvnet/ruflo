/**
 * #5662: memory_retrieve turned a refused or failed database read
 * (`getEntry` returning `success: false`) into a plain `found: false` miss
 * with no error, making a read refusal indistinguishable from an absent key.
 */
import { describe, it, expect, vi } from 'vitest';

const retrieval = vi.hoisted(() => ({
  result: { success: true, found: false } as Record<string, unknown>,
  throws: null as Error | null,
}));

vi.mock('../src/memory/memory-initializer.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEntry: vi.fn(async () => {
    if (retrieval.throws) throw retrieval.throws;
    return retrieval.result;
  }),
  checkMemoryInitialization: vi.fn(async () => ({ initialized: true, version: '3.0.0' })),
  initializeMemoryDatabase: vi.fn(async () => ({ success: true })),
  getHNSWStatus: vi.fn(() => ({ algorithm: 'none' })),
}));

import { memoryTools } from '../src/mcp-tools/memory-tools.js';

const memoryRetrieve = memoryTools.find((t) => t.name === 'memory_retrieve')!;

describe('memory_retrieve on a failed or refused read (#5662)', () => {
  it('reports the error instead of a plain miss when getEntry returns success: false', async () => {
    retrieval.result = {
      success: false,
      found: false,
      error: 'memory database has an active native WAL connection (found -wal/-shm sidecar)',
    };
    const out = (await memoryRetrieve.handler({ key: 'a', namespace: 'notes' })) as Record<string, unknown>;
    expect(out.success).toBe(false);
    expect(out.found).toBe(false);
    expect(out.value).toBeNull();
    expect(out.key).toBe('a');
    expect(out.namespace).toBe('notes');
    expect(out.error).toBe('memory database has an active native WAL connection (found -wal/-shm sidecar)');
  });

  it('preserves scope metadata and provides a fallback error message when error is omitted', async () => {
    retrieval.result = { success: false, found: false };
    const out = (await memoryRetrieve.handler({
      key: 'secret',
      namespace: 'prefs',
      scope: 'project',
      agentId: 'coder',
    })) as Record<string, unknown>;
    expect(out.success).toBe(false);
    expect(out.found).toBe(false);
    expect(out.value).toBeNull();
    expect(out.scope).toBe('project');
    expect(out.agentId).toBe('coder');
    expect(out.error).toBe('getEntry reported failure');
  });

  it('still returns a plain miss without error when the key genuinely does not exist', async () => {
    retrieval.result = { success: true, found: false };
    const out = (await memoryRetrieve.handler({ key: 'no-such', namespace: 'notes' })) as Record<string, unknown>;
    expect(out.success).toBeUndefined();
    expect(out.error).toBeUndefined();
    expect(out.found).toBe(false);
    expect(out.value).toBeNull();
  });

  it('still returns the stored entry when getEntry succeeds', async () => {
    retrieval.result = {
      success: true,
      found: true,
      entry: {
        id: '1',
        key: 'a',
        namespace: 'notes',
        content: '{"ok":true}',
        accessCount: 2,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
        hasEmbedding: false,
        tags: ['demo'],
      },
    };
    const out = (await memoryRetrieve.handler({ key: 'a', namespace: 'notes' })) as Record<string, unknown>;
    expect(out.found).toBe(true);
    expect(out.value).toEqual({ ok: true });
    expect(out.error).toBeUndefined();
  });

  it('returns success: false and preserves scope metadata when getEntry throws', async () => {
    retrieval.throws = new Error('disk read error');
    try {
      const out = (await memoryRetrieve.handler({
        key: 'a',
        namespace: 'notes',
        scope: 'local',
        agentId: 'coder',
      })) as Record<string, unknown>;
      expect(out.success).toBe(false);
      expect(out.found).toBe(false);
      expect(out.value).toBeNull();
      expect(out.scope).toBe('local');
      expect(out.agentId).toBe('coder');
      expect(out.error).toBe('disk read error');
    } finally {
      retrieval.throws = null;
    }
  });
});
