/**
 * The bridge search is the primary `memory search` path. A stored vector whose
 * length differs from the query's came from another model; it must not get a
 * semantic score (the old cosineSim cut the longer vector short, so [1,0,0]
 * against [1,0,0,0] scored 1.0). Such rows stay findable by keyword and are
 * counted in skippedMismatchedEmbeddings, which the CLI warns about (#5596).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'ruflo-mismatched-dims-'));
const dbPath = join(root, 'memory.db');

let bridge: typeof import('../src/memory/memory-bridge.js');
let db: Database.Database;

beforeAll(async () => {
  const seed = new Database(dbPath);
  seed.exec(`
    CREATE TABLE memory_entries (
      id TEXT PRIMARY KEY, key TEXT NOT NULL, namespace TEXT DEFAULT 'default',
      content TEXT NOT NULL, type TEXT DEFAULT 'semantic', embedding TEXT,
      embedding_model TEXT DEFAULT 'local', embedding_dimensions INTEGER,
      tags TEXT, metadata TEXT, owner_id TEXT, created_at INTEGER, updated_at INTEGER,
      expires_at INTEGER, last_accessed_at INTEGER, access_count INTEGER DEFAULT 0,
      status TEXT, provenance_type TEXT DEFAULT 'unknown', UNIQUE(namespace, key)
    );
  `);
  const insert = seed.prepare(`INSERT INTO memory_entries (id, key, namespace, content, embedding, created_at, updated_at, status)
    VALUES (?, ?, 'fixture', ?, ?, 1, 1, 'active')`);
  insert.run('same', 'key/same', 'unrelated text', JSON.stringify([0.6, 0.8, 0, 0]));
  insert.run('short', 'key/short', 'notes about kayaks', JSON.stringify([1, 0, 0]));
  seed.close();

  bridge = await import('../src/memory/memory-bridge.js');
  db = new Database(dbPath);
  bridge.__setMemoryBridgeRegistryForTests({
    getAgentDB: () => ({ database: db, embedder: { embed: async () => Float32Array.from([1, 0, 0, 0]), backend: 'test' } }),
    get: () => null,
  });
});

afterAll(() => {
  db?.close();
  rmSync(root, { recursive: true, force: true });
});

const search = (query: string) =>
  bridge.bridgeSearchEntries({ query, namespace: 'fixture', limit: 10, threshold: 0.3, dbPath });

describe('bridge search with vectors of different lengths', () => {
  it('gives a shorter vector no semantic score and counts it', async () => {
    const r = await search('zzz');
    expect(r?.searchMethod).toBe('hybrid-bm25-semantic');
    expect(r!.results.map(x => x.key)).toEqual(['key/same']);
    expect(r!.results[0]!.score).toBeCloseTo(0.6, 10);
    expect(r!.skippedMismatchedEmbeddings).toBe(1);
  });

  it('still finds the mismatched row by keyword', async () => {
    const r = await search('kayaks');
    const hit = r!.results.find(x => x.key === 'key/short');
    expect(hit).toBeDefined();
    expect(hit!.provenance).toMatch(/^semantic:0\.000\+lexical:/);
  });
});
