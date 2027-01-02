/**
 * #5665: When the native bridge is off (`CLAUDE_FLOW_DISABLE_BRIDGE=1`),
 * `searchEntries()` consulted the process-wide HNSW singleton (which only
 * indexes the default store) for any `dbPath` and only checked SQLite for
 * `(namespace, key)` liveness, returning content from the default store when
 * an explicit non-default store contained the same namespace and key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const vectorStore = vi.hoisted(() => {
  const rows = new Map<string, Float32Array>();
  return {
    rows,
    reset() {
      rows.clear();
    },
    factory: () => ({
      default: {
        VectorDb: class {
          async len() {
            return rows.size;
          }
          async insert({ id, vector }: { id: string; vector: Float32Array }) {
            rows.set(id, vector);
          }
          async search({ k }: { vector: Float32Array; k: number }) {
            return Array.from(rows.keys())
              .slice(0, k)
              .map((id) => ({ id, score: 0 }));
          }
        },
      },
    }),
  };
});

vi.mock('/@id/@ruvector/core', vectorStore.factory);
vi.mock('@ruvector/core', vectorStore.factory);

vi.mock('../src/memory/intelligence.js', () => ({
  initializeIntelligence: async () => ({}),
  recordSignalProcessed() {},
}));

const memory = await import('../src/memory/memory-initializer.js');
const { memoryTools } = await import('../src/mcp-tools/memory-tools.js');

const memorySearchTool = memoryTools.find((t) => t.name === 'memory_search')!;

let root: string;
let swarm: string;
let defaultDb: string;
let otherDb: string;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-search-dbpath-5665-')));
  swarm = join(root, '.swarm');
  mkdirSync(swarm, { recursive: true });
  defaultDb = join(swarm, 'memory.db');
  otherDb = join(root, 'other.db');

  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', swarm);
  vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '1');
  vi.stubEnv('CLAUDE_FLOW_DB_PATH', '');
  vectorStore.reset();
  memory.clearHNSWIndex();
  memory._resetMemoryRootCache();

  await memory.initializeMemoryDatabase({ dbPath: defaultDb });
  await memory.initializeMemoryDatabase({ dbPath: otherDb });
});

afterEach(() => {
  vectorStore.reset();
  memory.clearHNSWIndex();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  memory._resetMemoryRootCache();
  rmSync(root, { recursive: true, force: true });
});

describe('#5665 explicit dbPath search isolation with bridge disabled', () => {
  it('returns content from the explicit store instead of the default HNSW index on same namespace/key', async () => {
    const storeOther = await memory.storeEntry({
      key: 'release',
      namespace: 'notes',
      value: 'release checklist of the OTHER store',
      dbPath: otherDb,
      upsert: true,
    });
    expect(storeOther.success).toBe(true);

    const storeDefault = await memory.storeEntry({
      key: 'release',
      namespace: 'notes',
      value: 'release checklist of the DEFAULT store',
      upsert: true,
    });
    expect(storeDefault.success).toBe(true);
    // Confirm the in-process HNSW singleton is populated with the default store entry.
    expect(memory.getHNSWStatus().initialized).toBe(true);
    expect(memory.getHNSWStatus().entryCount).toBeGreaterThan(0);

    const otherResult = await memory.searchEntries({
      query: 'release checklist',
      namespace: 'notes',
      dbPath: otherDb,
      limit: 1,
      threshold: 0,
    });
    expect(otherResult.success).toBe(true);
    expect(otherResult.results).toHaveLength(1);
    expect(otherResult.results[0].content).toContain('OTHER store');
    expect(otherResult.results[0].content).not.toContain('DEFAULT store');

    // Default store search (both implicit and explicit path to default memory.db)
    // still returns the default store's entry.
    const defaultImplicit = await memory.searchEntries({
      query: 'release checklist',
      namespace: 'notes',
      limit: 1,
      threshold: 0,
    });
    expect(defaultImplicit.success).toBe(true);
    expect(defaultImplicit.results[0].content).toContain('DEFAULT store');

    const defaultExplicit = await memory.searchEntries({
      query: 'release checklist',
      namespace: 'notes',
      dbPath: defaultDb,
      limit: 1,
      threshold: 0,
    });
    expect(defaultExplicit.success).toBe(true);
    expect(defaultExplicit.results[0].content).toContain('DEFAULT store');
  });

  it('isolates memory_search MCP tool queries targeting an explicit dbPath', async () => {
    await memory.storeEntry({
      key: 'release',
      namespace: 'notes',
      value: 'release checklist of the OTHER store',
      dbPath: otherDb,
      upsert: true,
    });
    await memory.storeEntry({
      key: 'release',
      namespace: 'notes',
      value: 'release checklist of the DEFAULT store',
      upsert: true,
    });

    const mcpRes = (await memorySearchTool.handler({
      query: 'release checklist',
      namespace: 'notes',
      dbPath: otherDb,
      limit: 1,
      threshold: 0,
    })) as { results: Array<{ value?: string; content?: string }> };

    expect(mcpRes.results).toHaveLength(1);
    const text = mcpRes.results[0].value ?? mcpRes.results[0].content ?? '';
    expect(text).toContain('OTHER store');
    expect(text).not.toContain('DEFAULT store');
  });

  it('skips the default HNSW singleton in searchHNSWIndex when given a non-default dbPath', async () => {
    await memory.storeEntry({
      key: 'release',
      namespace: 'notes',
      value: 'release checklist of the DEFAULT store',
      upsert: true,
    });
    const emb = (await memory.generateEmbedding('release checklist')).embedding;

    const nonDefault = await memory.searchHNSWIndex(emb, {
      k: 5,
      namespace: 'notes',
      existingOnly: true,
      dbPath: otherDb,
    });
    expect(nonDefault).toBeNull();

    const defaultHits = await memory.searchHNSWIndex(emb, {
      k: 5,
      namespace: 'notes',
      existingOnly: true,
      dbPath: defaultDb,
    });
    expect(defaultHits).not.toBeNull();
    expect(defaultHits![0].content).toContain('DEFAULT store');
  });
});
