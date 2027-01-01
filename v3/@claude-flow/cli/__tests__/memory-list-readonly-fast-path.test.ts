/**
 * bridgeListEntries reads the store through a short-lived read-only handle
 * while no registry is open for it, instead of booting AgentDB (~280 ms for a
 * one-shot `memory list`). The rows must be the same as the registry path's,
 * and anything the read-only handle cannot read falls back to the registry.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'ruflo-list-fast-'));
const fullPath = join(root, 'full.db');
const legacyPath = join(root, 'legacy.db');

let bridge: typeof import('../src/memory/memory-bridge.js');

const SCHEMA = `
  CREATE TABLE memory_entries (
    id TEXT PRIMARY KEY, key TEXT NOT NULL, namespace TEXT DEFAULT 'default',
    content TEXT NOT NULL, type TEXT DEFAULT 'semantic', embedding TEXT,
    embedding_model TEXT DEFAULT 'local', embedding_dimensions INTEGER,
    tags TEXT, metadata TEXT, owner_id TEXT, created_at INTEGER, updated_at INTEGER,
    expires_at INTEGER, last_accessed_at INTEGER, access_count INTEGER DEFAULT 0,
    status TEXT, provenance_type TEXT DEFAULT 'unknown', UNIQUE(namespace, key)
  );`;

beforeAll(async () => {
  const db = new Database(fullPath);
  db.exec(SCHEMA);
  const ins = db.prepare(`INSERT INTO memory_entries (id, key, namespace, content, embedding, tags, created_at, updated_at, expires_at, status, provenance_type, access_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const vec = JSON.stringify([0.1, 0.2, 0.3, 0.4]);
  ins.run('a', 'alpha', 'ns1', 'first entry', vec, '["prod","x"]', 1, 10, null, 'active', 'user_claim', 2);
  ins.run('b', 'beta', 'ns1', 'second entry', null, '["dev"]', 2, 20, null, null, 'agent_output', 0);
  ins.run('c', 'gamma', 'ns2', 'third entry', vec, '["prod"]', 3, 30, null, 'active', 'unknown', 5);
  ins.run('d', 'delta', 'ns1', 'deleted entry', null, null, 4, 40, null, 'deleted', 'unknown', 0);
  ins.run('e', 'eps', 'ns1', 'expired entry', null, null, 5, 50, 1000, 'active', 'unknown', 0);
  db.close();

  const legacy = new Database(legacyPath);
  legacy.exec(`CREATE TABLE memory_entries (id TEXT PRIMARY KEY, key TEXT, namespace TEXT, content TEXT, status TEXT, updated_at INTEGER)`);
  legacy.prepare(`INSERT INTO memory_entries VALUES ('z', 'old', 'default', 'pre-migration row', 'active', 1)`).run();
  legacy.close();

  bridge = await import('../src/memory/memory-bridge.js');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  bridge.__setMemoryBridgeRegistryForTests(null);
});

const cases = [
  {},
  { namespace: 'ns1' },
  { tags: ['prod'] },
  { provenanceFilter: ['user_claim', 'agent_output'] },
  { includeContent: true, limit: 2, offset: 1 },
  { includeEmbedding: true },
  { includeExpired: true },
];

describe('bridgeListEntries read-only fast path', () => {
  it('returns the registry path’s rows without opening the registry', async () => {
    for (const opts of cases) {
      bridge.__setMemoryBridgeRegistryForTests(null);
      const before = bridge.bridgeReadOnlyReadCount();
      const quick = await bridge.bridgeListEntries({ ...opts, dbPath: fullPath });
      expect(bridge.bridgeReadOnlyReadCount()).toBe(before + 1);
      expect(quick?.success).toBe(true);

      const db = new Database(fullPath);
      try {
        bridge.__setMemoryBridgeRegistryForTests({ getAgentDB: () => ({ database: db }), get: () => null });
        const viaRegistry = await bridge.bridgeListEntries({ ...opts, dbPath: fullPath });
        expect(quick).toEqual(viaRegistry);
      } finally {
        bridge.__setMemoryBridgeRegistryForTests(null);
        db.close();
      }
    }
  });

  it('applies the live-row, namespace and tag filters', async () => {
    const all = await bridge.bridgeListEntries({ dbPath: fullPath });
    expect(all!.entries.map(e => e.key)).toEqual(['gamma', 'beta', 'alpha']);
    expect(all!.total).toBe(3);
    const tagged = await bridge.bridgeListEntries({ dbPath: fullPath, tags: ['prod'], namespace: 'ns1' });
    expect(tagged!.entries.map(e => e.key)).toEqual(['alpha']);
  });

  it('leaves a schema that predates a listed column to the registry', async () => {
    const before = bridge.bridgeReadOnlyReadCount();
    await bridge.bridgeListEntries({ dbPath: legacyPath }).catch(() => null);
    expect(bridge.bridgeReadOnlyReadCount()).toBe(before);
  });

  it('leaves a missing store to the registry', async () => {
    const before = bridge.bridgeReadOnlyReadCount();
    await bridge.bridgeListEntries({ dbPath: join(root, 'missing', 'none.db') }).catch(() => null);
    expect(bridge.bridgeReadOnlyReadCount()).toBe(before);
  });

  it('leaves a test registry in charge', async () => {
    const getAgentDB = vi.fn(() => null);
    bridge.__setMemoryBridgeRegistryForTests({ getAgentDB, get: () => null });
    expect(await bridge.bridgeListEntries({ dbPath: fullPath })).toBeNull();
    expect(getAgentDB).toHaveBeenCalled();
  });
});

describe('bridgeGetEntry read-only fast path', () => {
  const lookups = [
    { key: 'alpha', namespace: 'ns1' },
    { key: 'beta', namespace: 'ns1' },
    { key: 'gamma', namespace: 'ns2' },
    { key: 'gamma', namespace: 'ns1' },
    { key: 'delta', namespace: 'ns1' },
    { key: 'eps', namespace: 'ns1' },
    { key: 'nope' },
  ];

  it('returns the registry path’s entry without opening the registry', async () => {
    for (const q of lookups) {
      bridge.__setMemoryBridgeRegistryForTests(null);
      const before = bridge.bridgeReadOnlyReadCount();
      const quick = await bridge.bridgeGetEntry({ ...q, dbPath: fullPath });
      expect(bridge.bridgeReadOnlyReadCount()).toBe(before + 1);

      const db = new Database(fullPath);
      try {
        bridge.__setMemoryBridgeRegistryForTests({ getAgentDB: () => ({ database: db }), get: () => null });
        const viaRegistry = await bridge.bridgeGetEntry({ ...q, dbPath: fullPath });
        const strip = (r: any) => r?.entry ? { ...r, entry: { ...r.entry, createdAt: undefined, updatedAt: undefined } } : r;
        expect(strip(quick)).toEqual(strip(viaRegistry));
      } finally {
        bridge.__setMemoryBridgeRegistryForTests(null);
        db.close();
      }
    }
  });

  it('finds live rows only', async () => {
    const hit = await bridge.bridgeGetEntry({ key: 'alpha', namespace: 'ns1', dbPath: fullPath });
    expect(hit).toMatchObject({ success: true, found: true, entry: { key: 'alpha', content: 'first entry', hasEmbedding: true, tags: ['prod', 'x'] } });
    for (const key of ['delta', 'eps']) {
      expect(await bridge.bridgeGetEntry({ key, namespace: 'ns1', dbPath: fullPath })).toEqual({ success: true, found: false });
    }
  });

  it('leaves a schema that predates a read column to the registry', async () => {
    const before = bridge.bridgeReadOnlyReadCount();
    await bridge.bridgeGetEntry({ key: 'old', dbPath: legacyPath }).catch(() => null);
    expect(bridge.bridgeReadOnlyReadCount()).toBe(before);
  });

  it('leaves a test registry in charge', async () => {
    const getAgentDB = vi.fn(() => null);
    bridge.__setMemoryBridgeRegistryForTests({ getAgentDB, get: () => null });
    expect(await bridge.bridgeGetEntry({ key: 'alpha', namespace: 'ns1', dbPath: fullPath })).toBeNull();
    expect(getAgentDB).toHaveBeenCalled();
  });
});
