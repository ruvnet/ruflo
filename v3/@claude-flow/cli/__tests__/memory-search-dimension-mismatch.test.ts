/**
 * A store can hold vectors from two embedding models (e.g. 128-dim hash
 * vectors written before ONNX was available, 384-dim ONNX ones after).
 * cosineSim used to score such a pair over the shorter length, so a row whose
 * vector happened to match the first dimensions of the query ranked as a
 * near-perfect hit with no relation to the text. Vectors of different
 * dimensions are not comparable: the row is scored as no semantic match and
 * can still be found by keyword.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('bcryptjs', () => ({}));

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'mem-dim-mismatch-'));
  vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', root);
  vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '1');
  vi.stubEnv('CLAUDE_FLOW_ENCRYPT_AT_REST', '0');
  vi.resetModules();
});
afterEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** Give one row a vector of another model, written straight into the store file. */
async function setEmbedding(dbPath: string, key: string, vector: number[]): Promise<void> {
  const initSqlJs = (await import('sql.js')).default;
  const SQL = await initSqlJs();
  const db = new SQL.Database(readFileSync(dbPath));
  db.run('UPDATE memory_entries SET embedding = ?, embedding_dimensions = ? WHERE key = ?',
    [JSON.stringify(vector), vector.length, key]);
  writeFileSync(dbPath, Buffer.from(db.export()));
  db.close();
}

describe('memory search across embedding dimensions (sql.js path)', () => {
  it('does not score a vector of another dimension against the query', async () => {
    const memory = await import('../src/memory/memory-initializer.js');
    expect((await memory.initializeMemoryDatabase({ force: true, migrate: false })).success).toBe(true);
    const dbPath = memory.resolveDbPath(undefined);

    const query = 'quarterly revenue forecast';
    await memory.storeEntry({ key: 'related', namespace: 'n', value: 'quarterly revenue forecast for the sales team' } as never);
    await memory.storeEntry({ key: 'other-model', namespace: 'n', value: 'zzzz qqqq xxxx', generateEmbeddingFlag: false } as never);

    // The first dimensions of the query's own vector: over the shorter length
    // this is a perfect match, though the text shares nothing with the query.
    const { embedding } = await memory.generateEmbedding(query);
    expect(embedding.length).toBeGreaterThan(8);
    await setEmbedding(dbPath, 'other-model', embedding.slice(0, Math.floor(embedding.length / 3)));

    const { results } = await memory.searchEntries({ query, namespace: 'n', limit: 5, threshold: 0.3 });
    expect(results.map(r => r.key)).toContain('related');
    expect(results.map(r => r.key)).not.toContain('other-model');
  });

  it('still finds such a row by keyword', async () => {
    const memory = await import('../src/memory/memory-initializer.js');
    expect((await memory.initializeMemoryDatabase({ force: true, migrate: false })).success).toBe(true);
    const dbPath = memory.resolveDbPath(undefined);

    await memory.storeEntry({ key: 'old-vector', namespace: 'n', value: 'kubernetes ingress timeout', generateEmbeddingFlag: false } as never);
    await setEmbedding(dbPath, 'old-vector', Array.from({ length: 16 }, (_, i) => Math.sin(i + 1)));

    const { results } = await memory.searchEntries({ query: 'kubernetes ingress timeout', namespace: 'n', limit: 5, threshold: 0.3 });
    expect(results.map(r => r.key)).toContain('old-vector');
  });
});
