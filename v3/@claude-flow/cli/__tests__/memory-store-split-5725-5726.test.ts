/**
 * #5725: when the default AgentDB store (agentdb-memory.db) exists but is not
 * a SQLite database, calls that name no dbPath (the MCP memory tools) fell
 * back to memory.db: reads looked empty and saves landed in the wrong file.
 * They must refuse with the reason. A missing file, a healthy file that only
 * failed to open (#5659 lock case), and a disabled bridge still fall back.
 *
 * #5726: `memory store --no-embedding` wrote only memory.db, so MCP sessions,
 * which read agentdb-memory.db, never saw the entry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
let agentDb: string;
let memoryDb: string;
/** Simulates AgentDB failing to open the default store (damage or a lock). */
let failAgentDbOpen: boolean;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-store-split-5725-')));
  swarm = join(root, '.swarm');
  mkdirSync(swarm, { recursive: true });
  agentDb = join(swarm, 'agentdb-memory.db');
  memoryDb = join(swarm, 'memory.db');
  failAgentDbOpen = false;

  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', swarm);
  vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '');
  vi.stubEnv('CLAUDE_FLOW_DB_PATH', '');
  memory.clearHNSWIndex();
  memory._resetMemoryRootCache();

  bridge.__setMemoryBridgeRegistryFactoryForTests(() => {
    let db: Database.Database | null = null;
    return {
      async initialize({ dbPath }: { dbPath: string }) {
        if (failAgentDbOpen && dbPath === agentDb) return;
        db = new Database(dbPath);
      },
      get() { return null; },
      getAgentDB() {
        if (!db) return null;
        return { database: db, embedder: { pipeline: {}, embed: async () => [1, 0, 0] } };
      },
      async shutdown() { db?.close(); },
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
    return db.prepare('SELECT content, embedding FROM memory_entries WHERE key = ?').get(key) as
      { content: string; embedding: string | null } | undefined;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

function damageHeader(file: string): void {
  const fd = openSync(file, 'r+');
  try { writeSync(fd, 'damaged header', 0); } finally { closeSync(fd); }
}

async function resetBridge(): Promise<void> {
  await bridge.shutdownBridge();
  bridge._resetRegistryCacheForTest();
}

describe('#5726 memory store --no-embedding reaches the store MCP sessions read', () => {
  it('mirrors a row stored without a vector into agentdb-memory.db', async () => {
    const stored = await memory.storeEntry({
      key: 'plain', value: 'The boat needs oil.', namespace: 'n',
      generateEmbeddingFlag: false, dbPath: memory.resolveDbPath(),
    });
    expect(stored.success).toBe(true);

    // The MCP path: no dbPath, so the default AgentDB store.
    const got = await memory.getEntry({ key: 'plain', namespace: 'n' });
    expect(got.found).toBe(true);
    expect(got.entry?.content).toBe('The boat needs oil.');
    expect(got.entry?.hasEmbedding).toBe(false);
  });

  it('a --no-embedding upsert replaces the mirrored value and clears its old vector', async () => {
    const first = await memory.storeEntry({
      key: 'normal', value: 'The bicycle needs grease.', namespace: 'n', dbPath: memory.resolveDbPath(),
    });
    expect(first.success).toBe(true);
    expect(readRow(agentDb, 'normal')?.embedding).toBeTruthy();

    const second = await memory.storeEntry({
      key: 'normal', value: 'The bicycle needs a new chain.', namespace: 'n',
      generateEmbeddingFlag: false, upsert: true, dbPath: memory.resolveDbPath(),
    });
    expect(second.success).toBe(true);
    await resetBridge();

    expect(readRow(agentDb, 'normal')).toEqual({ content: 'The bicycle needs a new chain.', embedding: null });
  });
});

describe('#5725 a damaged agentdb-memory.db is refused, not replaced by memory.db', () => {
  async function seedThenDamage(): Promise<void> {
    const seed = await memory.storeEntry({ key: 'a', value: 'first note', namespace: 'n' });
    expect(seed.success).toBe(true);
    await resetBridge();
    damageHeader(agentDb);
    failAgentDbOpen = true;
  }

  it('every default-store call fails with the reason', async () => {
    await seedThenDamage();

    const got = await memory.getEntry({ key: 'a', namespace: 'n' });
    expect(got.success).toBe(false);
    expect(got.error).toMatch(/agentdb-memory\.db is not a SQLite database/);

    const list = await memory.listEntries({ namespace: 'n' });
    expect(list.success).toBe(false);
    expect(list.error).toMatch(/not a SQLite database/);

    const search = await memory.searchEntries({ query: 'first note', namespace: 'n' });
    expect(search.success).toBe(false);
    expect(search.error).toMatch(/not a SQLite database/);

    const del = await memory.deleteEntry({ key: 'a', namespace: 'n' });
    expect(del.success).toBe(false);
    expect(del.error).toMatch(/not a SQLite database/);

    const store = await memory.storeEntry({ key: 'b', value: 'second note', namespace: 'n', generateEmbeddingFlag: false });
    expect(store.success).toBe(false);
    expect(store.error).toMatch(/not a SQLite database/);
    expect(existsSync(memoryDb) ? readRow(memoryDb, 'b') : undefined).toBeUndefined();
  });

  it('an explicit dbPath still reaches its own store', async () => {
    await seedThenDamage();
    const explicit = join(root, 'other.db');
    await memory.initializeMemoryDatabase({ dbPath: explicit });
    const store = await memory.storeEntry({ key: 'b', value: 'second note', namespace: 'n', generateEmbeddingFlag: false, dbPath: explicit });
    expect(store.error).toBeUndefined();
    expect(store.success).toBe(true);
  });

  it('a healthy file that fails to open (lock) still falls back', async () => {
    const seed = await memory.storeEntry({ key: 'a', value: 'first note', namespace: 'n' });
    expect(seed.success).toBe(true);
    await resetBridge();
    failAgentDbOpen = true;
    await memory.initializeMemoryDatabase({});

    const store = await memory.storeEntry({ key: 'b', value: 'second note', namespace: 'n', generateEmbeddingFlag: false });
    expect(store.error).toBeUndefined();
    expect(store.success).toBe(true);
  });

  it('a fresh project with no agentdb file still works', async () => {
    failAgentDbOpen = true;
    await memory.initializeMemoryDatabase({});
    expect(existsSync(agentDb)).toBe(false);
    const store = await memory.storeEntry({ key: 'b', value: 'second note', namespace: 'n', generateEmbeddingFlag: false });
    expect(store.error).toBeUndefined();
    expect(store.success).toBe(true);
    const got = await memory.getEntry({ key: 'b', namespace: 'n' });
    expect(got.found).toBe(true);
  });

  it('with the bridge disabled, memory.db is the intended store', async () => {
    await seedThenDamage();
    vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '1');
    expect(bridge.damagedDefaultAgentDbReason()).toBeNull();
  });
});
