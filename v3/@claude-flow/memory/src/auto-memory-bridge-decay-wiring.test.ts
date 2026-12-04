/**
 * Discriminating tests for AutoMemoryBridge <-> LearningBridge.decayConfidences()
 * wiring (dream-cycle 2026-12-03, memory surface).
 *
 * LearningBridge.decayConfidences() has existed, and been unit-tested in
 * isolation (learning-bridge.test.ts), since the bridge was added — but
 * nothing in AutoMemoryBridge.syncToAutoMemory() (the one production call
 * site, invoked on session-end or periodically) ever called it, despite
 * `ruflo init`-generated project docs stating as fact: "Confidence evolves:
 * +0.03 on access, -0.005/hour decay." These tests reproduce that gap
 * directly against the real production path.
 */
import { describe, it, expect, vi } from 'vitest';
import { AutoMemoryBridge } from './auto-memory-bridge.js';
import type { IMemoryBackend, MemoryEntry } from './types.js';

function createMockBackend(): IMemoryBackend {
  return {
    initialize: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    store: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    getByKey: vi.fn().mockResolvedValue(null),
    update: vi.fn().mockResolvedValue(null),
    delete: vi.fn().mockResolvedValue(true),
    query: vi.fn().mockResolvedValue([]),
    search: vi.fn().mockResolvedValue([]),
    bulkInsert: vi.fn().mockResolvedValue(undefined),
    bulkDelete: vi.fn().mockResolvedValue(0),
    count: vi.fn().mockResolvedValue(0),
    listNamespaces: vi.fn().mockResolvedValue([]),
    clearNamespace: vi.fn().mockResolvedValue(0),
    getStats: vi.fn().mockResolvedValue({
      totalEntries: 0,
      entriesByNamespace: {},
      entriesByType: {},
      memoryUsage: 0,
      avgQueryTime: 0,
      avgSearchTime: 0,
    }),
    healthCheck: vi.fn().mockResolvedValue({ status: 'healthy', components: {} }),
  } as unknown as IMemoryBackend;
}

function createStaleEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  const twoHoursAgo = Date.now() - 2 * 3_600_000;
  return {
    id: 'stale-insight',
    key: 'insight:debugging:12345:0',
    content: 'HNSW index requires initialization',
    type: 'semantic',
    namespace: 'learnings',
    tags: ['insight'],
    metadata: { confidence: 0.8 },
    accessLevel: 'private',
    createdAt: twoHoursAgo,
    updatedAt: twoHoursAgo,
    version: 1,
    references: [],
    accessCount: 0,
    lastAccessedAt: twoHoursAgo,
    ...overrides,
  };
}

describe('AutoMemoryBridge -> LearningBridge.decayConfidences() wiring (discriminating)', () => {
  it('syncToAutoMemory() decays a stale learnings-namespace entry via the real learning bridge', async () => {
    const backend = createMockBackend();
    (backend.query as any).mockResolvedValue([createStaleEntry()]);

    const bridge = new AutoMemoryBridge(backend, {
      memoryDir: '/tmp/decay-wiring-test',
      learning: { consolidationThreshold: 99999 }, // keep consolidate() a no-op; isolate decay
    });

    await bridge.syncToAutoMemory();

    expect(backend.query).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: 'learnings' }),
    );
    expect(backend.update).toHaveBeenCalledTimes(1);
    const [updatedId, update] = (backend.update as any).mock.calls[0];
    expect(updatedId).toBe('stale-insight');
    expect(update.metadata.confidence).toBeCloseTo(0.79, 2);

    bridge.destroy();
  });

  it('control: a recently-updated entry is queried but not decayed', async () => {
    const backend = createMockBackend();
    (backend.query as any).mockResolvedValue([
      createStaleEntry({ id: 'fresh-insight', updatedAt: Date.now(), metadata: { confidence: 0.8 } }),
    ]);

    const bridge = new AutoMemoryBridge(backend, {
      memoryDir: '/tmp/decay-wiring-test-fresh',
      learning: { consolidationThreshold: 99999 },
    });

    await bridge.syncToAutoMemory();

    expect(backend.query).toHaveBeenCalled();
    expect(backend.update).not.toHaveBeenCalled();

    bridge.destroy();
  });

  it('control: without config.learning, syncToAutoMemory() never touches decay (no learning bridge constructed)', async () => {
    const backend = createMockBackend();
    (backend.query as any).mockResolvedValue([createStaleEntry()]);

    const bridge = new AutoMemoryBridge(backend, { memoryDir: '/tmp/decay-wiring-test-disabled' });

    await bridge.syncToAutoMemory();

    expect(backend.update).not.toHaveBeenCalled();

    bridge.destroy();
  });
});
