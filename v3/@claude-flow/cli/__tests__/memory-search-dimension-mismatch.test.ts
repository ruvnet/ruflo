/**
 * A store that mixes embedding models (e.g. rows written during a hash
 * fallback next to MiniLM rows) used to compare vectors of different lengths
 * by truncating both to the shorter one, so a mismatched row could score as
 * a near-perfect match. Mismatched rows now get no vector score, can still
 * match by keyword, and are counted in `skippedMismatchedEmbeddings`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  cosineSim,
  generateEmbedding,
  initializeMemoryDatabase,
  searchEntries,
  _resetMemoryRootCache,
} from '../src/memory/memory-initializer.js';

describe('cosineSim', () => {
  it('returns 0 for vectors of different lengths instead of truncating', () => {
    const a = [0.6, 0.8, 0, 0];
    expect(cosineSim(a, a)).toBeCloseTo(1);
    // The old code compared only the first two values and returned 1.
    expect(cosineSim(a, [0.6, 0.8])).toBe(0);
  });
});

describe('searchEntries with mixed embedding lengths', () => {
  let workdir = '';
  let dbPath = '';

  beforeEach(async () => {
    workdir = mkdtempSync(join(tmpdir(), 'mem-dim-mismatch-'));
    dbPath = join(workdir, '.swarm', 'memory.db');
    vi.spyOn(process, 'cwd').mockReturnValue(workdir);
    vi.stubEnv('CLAUDE_FLOW_DB_PATH', dbPath);
    vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', join(workdir, '.swarm'));
    vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '1');
    _resetMemoryRootCache();
    const init = await initializeMemoryDatabase({ dbPath, backend: 'hybrid', force: true, migrate: false });
    expect(init.success).toBe(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    _resetMemoryRootCache();
    rmSync(workdir, { recursive: true, force: true });
  });

  it('does not score a shorter vector as a match and reports it', async () => {
    const query = 'quarterly ledger reconciliation';
    const q = (await generateEmbedding(query)).embedding;
    expect(q.length).toBeGreaterThan(128);

    const db = new Database(dbPath);
    const insert = db.prepare(
      `INSERT INTO memory_entries (id, key, namespace, content, type, embedding, created_at, updated_at)
       VALUES (?, ?, 'mix', ?, 'semantic', ?, ?, ?)`,
    );
    const now = Date.now();
    insert.run('entry_same_len', 'same', 'unrelated words only', JSON.stringify(q), now, now);
    // Same leading values, different length: truncation made this score 1.0.
    insert.run('entry_short_vec', 'short', 'nothing in common here', JSON.stringify(q.slice(0, 128)), now, now);
    db.close();

    const result = await searchEntries({ query, namespace: 'mix', limit: 10, threshold: 0.5, dbPath });
    expect(result.success).toBe(true);
    const keys = result.results.map((r) => r.key);
    expect(keys).toContain('same');
    expect(keys).not.toContain('short');
    expect(result.skippedMismatchedEmbeddings).toBe(1);
  });
});
