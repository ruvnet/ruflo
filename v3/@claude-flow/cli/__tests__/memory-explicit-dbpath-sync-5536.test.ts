/**
 * #5536: An explicit `dbPath` passed to `storeEntry()` selected that store for
 * the primary write, but the subsequent `addToHNSWIndex()` call omitted the
 * path so `bridgeAddEmbedding()` upserted the key, content, and embedding into
 * the default AgentDB store (overwriting unrelated data) and mutated the
 * default store's HNSW index.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ruvectorCoreStub = vi.hoisted(() => () => ({
  default: {
    VectorDb: class {
      async len() { return 0; }
      async insert() {}
    },
  },
}));
vi.mock('/@id/@ruvector/core', ruvectorCoreStub);
vi.mock('@ruvector/core', ruvectorCoreStub);

vi.mock('../src/memory/intelligence.js', () => ({
  initializeIntelligence: async () => ({}),
  recordSignalProcessed() {},
}));

const bridge = await import('../src/memory/memory-bridge.js');
const memory = await import('../src/memory/memory-initializer.js');

let root: string;
let swarm: string;
let defaultAgentDb: string;
let explicitDb: string;
let upsertCounts: Map<string, number>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-explicit-dbpath-5536-')));
  swarm = join(root, '.swarm');
  mkdirSync(swarm, { recursive: true });
  defaultAgentDb = join(swarm, 'agentdb-memory.db');
  explicitDb = join(root, 'isolated.db');
  upsertCounts = new Map();

  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', swarm);
  vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '');
  vi.stubEnv('CLAUDE_FLOW_DB_PATH', '');
  memory.clearHNSWIndex();
  memory._resetMemoryRootCache();

  bridge.__setMemoryBridgeRegistryFactoryForTests(() => {
    let db: Database.Database;
    return {
      async initialize({ dbPath }: { dbPath: string }) {
        db = new Database(dbPath);
        const origPrepare = db.prepare.bind(db);
        db.prepare = ((sql: string) => {
          const stmt = origPrepare(sql);
          if (/INSERT\s+(?:OR\s+REPLACE\s+)?INTO\s+memory_entries/i.test(sql)) {
            const origRun = stmt.run.bind(stmt);
            stmt.run = (...args: unknown[]) => {
              const key = resolve(dbPath);
              upsertCounts.set(key, (upsertCounts.get(key) ?? 0) + 1);
              return origRun(...args);
            };
          }
          return stmt;
        }) as typeof db.prepare;
      },
      get() {
        return null;
      },
      getAgentDB() {
        return {
          database: db,
          embedder: {
            pipeline: {},
            embed: async (text: string) =>
              text.includes('pattern-vec') ? [0, 1, 0] : [1, 0, 0],
          },
        };
      },
      async shutdown() {
        db.close();
      },
    };
  });
});

afterEach(async () => {
  await bridge.shutdownBridge();
  bridge._resetRegistryCacheForTest();
  memory.clearHNSWIndex();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  memory._resetMemoryRootCache();
  rmSync(root, { recursive: true, force: true });
});

function readRow(dbFile: string, key: string) {
  const db = new Database(dbFile, { readonly: true });
  try {
    return db
      .prepare('SELECT content, tags, expires_at FROM memory_entries WHERE key = ?')
      .get(key) as { content: string; tags: string | null; expires_at: number | null } | undefined;
  } finally {
    db.close();
  }
}

describe('#5536 explicit dbPath isolation during embedding sync', () => {
  it('writes only to the explicit store without overwriting the default store or replaying the write', async () => {
    // Seed the default AgentDB store (A) via an implicit write.
    const seed = await memory.storeEntry({ key: 'x', value: 'original', upsert: true });
    expect(seed.success).toBe(true);

    // Write the same key to an explicit unrelated file (B).
    const res = await memory.storeEntry({
      key: 'x',
      value: 'selected',
      tags: ['isolated'],
      ttl: 120,
      dbPath: explicitDb,
      upsert: true,
    });
    expect(res.success).toBe(true);
    await bridge.shutdownBridge();

    // A must keep its original content and receive no extra write; B gets the new row once.
    expect(readRow(defaultAgentDb, 'x')?.content).toBe('original');
    expect(readRow(explicitDb, 'x')?.content).toBe('selected');
    expect(readRow(explicitDb, 'x')?.tags).toBe('["isolated"]');
    expect(readRow(explicitDb, 'x')?.expires_at).toEqual(expect.any(Number));
    expect(upsertCounts.get(resolve(defaultAgentDb))).toBe(1);
    expect(upsertCounts.get(resolve(explicitDb))).toBe(1);
  });

  it('preserves implicit default routing without replaying the primary write', async () => {
    const first = await memory.storeEntry({ key: 'k', value: 'v1', upsert: true });
    expect(first.success).toBe(true);
    const second = await memory.storeEntry({ key: 'k', value: 'v2', upsert: true });
    expect(second.success).toBe(true);
    await bridge.shutdownBridge();

    expect(readRow(defaultAgentDb, 'k')?.content).toBe('v2');
    expect(upsertCounts.get(resolve(defaultAgentDb))).toBe(2);
  });

  it('threads dbPath separately from tags and expiry in addToHNSWIndex', async () => {
    const seed = await memory.storeEntry({ key: 'x', value: 'original', upsert: true });
    expect(seed.success).toBe(true);

    // Seed B with the table schema first via a non-embedded store, then sync embedding directly.
    const initB = await memory.storeEntry({
      key: 'x',
      value: 'before-embed',
      dbPath: explicitDb,
      generateEmbeddingFlag: false,
      upsert: true,
    });
    expect(initB.success).toBe(true);

    const expiry = Date.now() + 60_000;
    const synced = await memory.addToHNSWIndex(
      initB.id,
      [1, 0, 0],
      { id: initB.id, key: 'x', namespace: 'default', content: 'from-add-to-hnsw' },
      { tags: ['t1', 't2'], expiresAt: expiry },
      explicitDb,
    );
    expect(synced).toBe(true);
    await bridge.shutdownBridge();

    expect(readRow(defaultAgentDb, 'x')?.content).toBe('original');
    expect(readRow(explicitDb, 'x')).toEqual({
      content: 'from-add-to-hnsw',
      tags: '["t1","t2"]',
      expires_at: expiry,
    });
  });

  it('does not mutate the default HNSW index on explicit non-default writes', async () => {
    // Populate the default in-memory HNSW index with an entry for key 'x'.
    vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '1');
    const addedDefault = await memory.addToHNSWIndex('default_id', [1, 0, 0], {
      id: 'default_id',
      key: 'x',
      namespace: 'default',
      content: 'default-hnsw-entry',
    });
    expect(addedDefault).toBe(true);

    // An explicit non-default addToHNSWIndex must not touch the default HNSW cache.
    const addedExplicit = await memory.addToHNSWIndex(
      'explicit_id',
      [0, 1, 0],
      { id: 'explicit_id', key: 'x', namespace: 'default', content: 'explicit-hnsw-entry' },
      undefined,
      explicitDb,
    );
    expect(addedExplicit).toBe(false);

    const idx = await memory.getHNSWIndex({ dimensions: 3 });
    expect(idx?.entries.has('default_id')).toBe(true);
    expect(idx?.entries.has('explicit_id')).toBe(false);

    // Re-enable bridge and perform an explicit storeEntry for key 'x' into B:
    // default HNSW cache must STILL retain 'default_id' (not removed by removeHNSWEntriesByKey).
    vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '');
    const res = await memory.storeEntry({
      key: 'x',
      value: 'selected-in-B',
      dbPath: explicitDb,
      upsert: true,
    });
    expect(res.success).toBe(true);
    expect(idx?.entries.has('default_id')).toBe(true);
    expect(idx?.entries.has('explicit_id')).toBe(false);
  });

  it('keeps default store untouched when bridgeStorePattern falls back to bridgeStoreEntry with explicit dbPath', async () => {
    const seed = await memory.storeEntry({ key: 'existing', value: 'original', upsert: true });
    expect(seed.success).toBe(true);

    const res = await bridge.bridgeStorePattern({
      pattern: 'explicit-pattern',
      type: 'general',
      confidence: 0.9,
      dbPath: explicitDb,
    });
    expect(res?.success).toBe(true);
    expect(res?.controller).toBe('bridge-fallback');
    await bridge.shutdownBridge();

    expect(readRow(defaultAgentDb, 'existing')?.content).toBe('original');
    expect(readRow(defaultAgentDb, res!.patternId)).toBeUndefined();
    expect(readRow(explicitDb, res!.patternId)).toBeDefined();
    expect(upsertCounts.get(resolve(defaultAgentDb))).toBe(1);
    expect(upsertCounts.get(resolve(explicitDb))).toBe(1);
  });

  it('treats CLAUDE_FLOW_DB_PATH as a single-store override without mirroring to agentdb-memory.db', async () => {
    const seed = await memory.storeEntry({ key: 'x', value: 'original', upsert: true });
    expect(seed.success).toBe(true);

    const defaultPrimary = join(swarm, 'memory.db');
    vi.stubEnv('CLAUDE_FLOW_DB_PATH', defaultPrimary);
    const res = await memory.storeEntry({
      key: 'x',
      value: 'single-store-override',
      dbPath: defaultPrimary,
      upsert: true,
    });
    expect(res.success).toBe(true);
    await bridge.shutdownBridge();

    expect(readRow(defaultAgentDb, 'x')?.content).toBe('original');
    expect(readRow(defaultPrimary, 'x')?.content).toBe('single-store-override');
    expect(upsertCounts.get(resolve(defaultAgentDb))).toBe(1);
    expect(upsertCounts.get(resolve(defaultPrimary))).toBe(1);
  });

  it('keeps implicit-default entries and patterns searchable via semantic search and bridgeSearchPatterns', async () => {
    // Store an entry with no dbPath (embedder maps this to [1, 0, 0]).
    const entryRes = await memory.storeEntry({
      key: 'implicit-entry',
      value: 'cache invalidation guide',
      upsert: true,
    });
    expect(entryRes.success).toBe(true);

    // Store a pattern with no dbPath (embedder maps 'pattern-vec' to [0, 1, 0]).
    const patternRes = await bridge.bridgeStorePattern({
      pattern: 'pattern-vec retry with exponential backoff',
      type: 'general',
      confidence: 0.9,
    });
    expect(patternRes?.success).toBe(true);
    expect(patternRes?.controller).toBe('bridge-fallback');

    // Neither write should have replayed a duplicate upsert onto agentdb-memory.db.
    expect(upsertCounts.get(resolve(defaultAgentDb))).toBe(2);

    // Semantic search via memory.searchEntries & bridgeSearchEntries finds the entry
    // purely by vector similarity (query shares no keywords with the stored value).
    const entryHits = await memory.searchEntries({
      query: 'unrelated-token',
      namespace: 'default',
      threshold: 0.5,
    });
    expect(entryHits.success).toBe(true);
    expect(entryHits.results.some((r) => r.key === 'implicit-entry' && r.score > 0.5)).toBe(true);

    const hnswHits = await memory.searchHNSWIndex([1, 0, 0], { namespace: 'default', k: 5 });
    expect(hnswHits?.some((r) => r.key === 'implicit-entry' && r.score > 0.9)).toBe(true);

    // bridgeSearchPatterns finds the implicit pattern via bridge-fallback semantic search.
    const patternHits = await bridge.bridgeSearchPatterns({
      query: 'pattern-vec',
      topK: 5,
      minConfidence: 0.5,
    });
    expect(patternHits?.controller).toBe('bridge-fallback');
    expect(patternHits?.results.some((r) => r.id === patternRes!.patternId || r.content.includes('exponential backoff'))).toBe(true);
    expect(patternHits?.results[0]?.score).toBeGreaterThan(0.5);
  });
});
