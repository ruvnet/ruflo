/**
 * bridgeSearchEntries keeps parsed row embeddings between searches. A row is
 * reused only while its embedding text still matches the cached signature, so
 * writes from another connection — including ones that keep updated_at — are
 * picked up, and scores are the same as parsing every row.
 *
 * Real better-sqlite3 fixture, mocked registry only (same harness as #2982).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'ruflo-embedding-cache-'));
const dbPath = join(root, 'memory.db');
const ROWS = 6;
const vec = (i: number) => [Math.cos(i), Math.sin(i), 0.25 * i, 1 / (i + 1)];

let bridge: typeof import('../src/memory/memory-bridge.js');
let db: Database.Database;

function writer(): Database.Database {
  return new Database(dbPath);
}

beforeAll(async () => {
  const seed = writer();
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
    VALUES (?, ?, 'fixture', ?, ?, ?, ?, 'active')`);
  for (let i = 0; i < ROWS; i++) insert.run(`row-${i}`, `key/${i}`, `entry ${i}`, JSON.stringify(vec(i)), i, i);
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

const search = () => bridge.bridgeSearchEntries({ query: 'nothing lexical', namespace: 'fixture', limit: 50, threshold: -1, dbPath });
const scoreOf = (r: Awaited<ReturnType<typeof search>>, key: string) => r!.results.find(x => x.key === key)?.score;

describe('memory search embedding cache', () => {
  it('parses each embedding once and returns identical results on the next search', async () => {
    const before = bridge.bridgeEmbeddingParseCount();
    const first = await search();
    expect(first?.searchMethod).toBe('hybrid-bm25-semantic');
    expect(first!.results).toHaveLength(ROWS);
    expect(bridge.bridgeEmbeddingParseCount() - before).toBe(ROWS);

    const second = await search();
    expect(bridge.bridgeEmbeddingParseCount() - before).toBe(ROWS);
    expect(second!.results).toEqual(first!.results);
  });

  it('re-parses only a row whose embedding changed, even when updated_at did not', async () => {
    const old = scoreOf(await search(), 'key/3');
    const w = writer();
    w.prepare(`UPDATE memory_entries SET embedding = ? WHERE id = 'row-3'`).run(JSON.stringify([1, 0, 0, 0]));
    w.close();

    const before = bridge.bridgeEmbeddingParseCount();
    const after = await search();
    expect(bridge.bridgeEmbeddingParseCount() - before).toBe(1);
    expect(scoreOf(after, 'key/3')).not.toBe(old);
    expect(scoreOf(after, 'key/3')).toBeCloseTo(1, 10);
  });

  it('drops a deleted row without re-parsing the others', async () => {
    const w = writer();
    w.prepare(`UPDATE memory_entries SET status = 'deleted', updated_at = 999 WHERE id = 'row-1'`).run();
    w.close();

    const before = bridge.bridgeEmbeddingParseCount();
    const after = await search();
    expect(bridge.bridgeEmbeddingParseCount() - before).toBe(0);
    expect(after!.results.map(r => r.key)).not.toContain('key/1');
    expect(after!.results).toHaveLength(ROWS - 1);
  });
});
