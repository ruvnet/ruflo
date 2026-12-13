/**
 * A CLI `memory store` writes memory.db and mirrors the row into
 * agentdb-memory.db, the store the MCP tools read. The mirror row dropped the
 * entry's TTL and tags, so MCP memory_retrieve/memory_search kept returning an
 * entry after it expired, with no tags.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/memory/intelligence.js', () => ({ initializeIntelligence: async () => ({}), recordSignalProcessed() {} }));
const bridge = await import('../src/memory/memory-bridge.js');
const { storeEntry, _resetMemoryRootCache } = await import('../src/memory/memory-initializer.js');

let root: string;
let swarm: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ruflo-mirror-ttl-'));
  swarm = join(root, '.swarm');
  mkdirSync(swarm);
  // The bridge resolves its default store from the working directory.
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', swarm);
  vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '');
  vi.stubEnv('CLAUDE_FLOW_DB_PATH', '');
  _resetMemoryRootCache();
  bridge.__setMemoryBridgeRegistryFactoryForTests(() => {
    let db: Database.Database;
    return {
      async initialize({ dbPath }: { dbPath: string }) { db = new Database(dbPath); },
      get() { return null; },
      getAgentDB() { return { database: db, embedder: { pipeline: {}, embed: async () => [1, 0, 0] } }; },
      async shutdown() { db.close(); },
    };
  });
});
afterEach(async () => {
  await bridge.shutdownBridge();
  bridge._resetRegistryCacheForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  _resetMemoryRootCache();
  rmSync(root, { recursive: true, force: true });
});

function row(file: string, key: string) {
  const db = new Database(join(swarm, file), { readonly: true });
  try {
    return db.prepare('SELECT tags, expires_at FROM memory_entries WHERE key = ?').get(key) as { tags: string | null; expires_at: number | null };
  } finally { db.close(); }
}

it('mirrors the TTL and tags of a CLI store into the AgentDB store', async () => {
  const dbPath = join(swarm, 'memory.db');
  const result = await storeEntry({ key: 'short', value: 'short lived', tags: ['x', 'y'], ttl: 60, dbPath });
  expect(result.success).toBe(true);
  await bridge.shutdownBridge();

  const primary = row('memory.db', 'short');
  expect(primary.expires_at).toEqual(expect.any(Number));
  expect(row('agentdb-memory.db', 'short')).toEqual(primary);
});

it('clears the mirrored TTL and tags when the key is stored again without them', async () => {
  const dbPath = join(swarm, 'memory.db');
  await storeEntry({ key: 'k', value: 'first', tags: ['x'], ttl: 60, dbPath });
  await storeEntry({ key: 'k', value: 'second', dbPath, upsert: true });
  await bridge.shutdownBridge();

  expect(row('memory.db', 'k')).toEqual({ tags: null, expires_at: null });
  expect(row('agentdb-memory.db', 'k')).toEqual({ tags: null, expires_at: null });
});
