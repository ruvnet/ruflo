/**
 * #5299 — `memory cleanup --older-than` was accepted and forwarded by the CLI,
 * but memory_cleanup ignored it and only selected TTL-expired rows.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  _resetMemoryRootCache,
  initializeMemoryDatabase,
  storeEntry,
} from '../src/memory/memory-initializer.js';
import { memoryTools } from '../src/mcp-tools/memory-tools.js';

const ENV = ['CLAUDE_FLOW_MEMORY_PATH', 'CLAUDE_FLOW_DISABLE_BRIDGE', 'CLAUDE_FLOW_DB_PATH'];
const SAVED: Record<string, string | undefined> = {};
const DAY_MS = 24 * 60 * 60 * 1000;
let tmp: string;
let dbPath: string;

async function updateRows(sql: string, params: Array<string | number>): Promise<void> {
  const initSqlJs = (await import('sql.js')).default;
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(dbPath));
  db.run(sql, params);
  fs.writeFileSync(dbPath, Buffer.from(db.export()));
  db.close();
}

async function activeKeys(): Promise<string[]> {
  const initSqlJs = (await import('sql.js')).default;
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(dbPath));
  const rows = db.exec("SELECT key FROM memory_entries WHERE status = 'active' ORDER BY key");
  db.close();
  return (rows[0]?.values ?? []).map(([key]) => String(key));
}

beforeEach(async () => {
  for (const n of ENV) SAVED[n] = process.env[n];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-older-than-5299-'));
  dbPath = path.join(tmp, 'memory.db');
  process.env.CLAUDE_FLOW_MEMORY_PATH = tmp;
  process.env.CLAUDE_FLOW_DISABLE_BRIDGE = '1';
  delete process.env.CLAUDE_FLOW_DB_PATH;
  _resetMemoryRootCache();
  expect((await initializeMemoryDatabase({ dbPath, force: true, migrate: false })).success).toBe(true);

  await storeEntry({ key: 'old', value: 'old value', namespace: 'target', dbPath, generateEmbeddingFlag: false });
  await storeEntry({ key: 'recent', value: 'recent value', namespace: 'target', dbPath, generateEmbeddingFlag: false });
  await storeEntry({ key: 'expired', value: 'expired value', namespace: 'target', dbPath, generateEmbeddingFlag: false });
  const oldTimestamp = Date.now() - 31 * DAY_MS;
  await updateRows('UPDATE memory_entries SET updated_at = ? WHERE key IN (?, ?)', [oldTimestamp, 'old', 'expired']);
  await updateRows('UPDATE memory_entries SET expires_at = ? WHERE key = ?', [Date.now() - DAY_MS, 'expired']);
});

afterEach(() => {
  for (const n of ENV) {
    if (SAVED[n] === undefined) delete process.env[n];
    else process.env[n] = SAVED[n];
  }
  _resetMemoryRootCache();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('memory_cleanup olderThan (5299)', () => {
  const cleanup = memoryTools.find(t => t.name === 'memory_cleanup')!;

  it('dry run counts an old row as stale without double-counting an old expired row', async () => {
    const res = await cleanup.handler({ olderThan: '30d', dryRun: true }) as {
      candidates: { expired: number; stale: number; total: number };
    };
    expect(res.candidates).toMatchObject({ expired: 1, stale: 1, total: 2 });
    expect(await activeKeys()).toEqual(['expired', 'old', 'recent']);
  });

  it('real cleanup deletes old and expired rows but keeps a recent row', async () => {
    const res = await cleanup.handler({ olderThan: '30d', dryRun: false }) as {
      deleted: { entries: number };
    };
    expect(res.deleted.entries).toBe(2);
    expect(await activeKeys()).toEqual(['recent']);
  });

  it('without olderThan keeps the existing TTL-only behavior', async () => {
    const res = await cleanup.handler({ dryRun: false }) as {
      candidates: { expired: number; stale: number; total: number };
      deleted: { entries: number };
    };
    expect(res.candidates).toMatchObject({ expired: 1, stale: 0, total: 1 });
    expect(res.deleted.entries).toBe(1);
    expect(await activeKeys()).toEqual(['old', 'recent']);
  });

  it('rejects olderThan with expiredOnly before deleting any rows', async () => {
    await expect(cleanup.handler({ olderThan: '30d', expiredOnly: true, dryRun: false }))
      .rejects.toThrow('olderThan cannot be combined with expiredOnly');
    expect(await activeKeys()).toEqual(['expired', 'old', 'recent']);
  });

  it('expiredOnly alone prunes only expired rows', async () => {
    const res = await cleanup.handler({ expiredOnly: true, dryRun: false }) as {
      candidates: { expired: number; stale: number; total: number };
      deleted: { entries: number };
    };
    expect(res.candidates).toMatchObject({ expired: 1, stale: 0, total: 1 });
    expect(res.deleted.entries).toBe(1);
    expect(await activeKeys()).toEqual(['old', 'recent']);
  });

  it('treats null olderThan as absent when expiredOnly is enabled', async () => {
    const res = await cleanup.handler({ expiredOnly: true, olderThan: null, dryRun: false }) as {
      candidates: { expired: number; stale: number; total: number };
      deleted: { entries: number };
    };
    expect(res.candidates).toMatchObject({ expired: 1, stale: 0, total: 1 });
    expect(res.deleted.entries).toBe(1);
    expect(await activeKeys()).toEqual(['old', 'recent']);
  });

  it('treats null olderThan alone as absent', async () => {
    const res = await cleanup.handler({ olderThan: null, dryRun: false }) as {
      candidates: { expired: number; stale: number; total: number };
      deleted: { entries: number };
    };
    expect(res.candidates).toMatchObject({ expired: 1, stale: 0, total: 1 });
    expect(res.deleted.entries).toBe(1);
    expect(await activeKeys()).toEqual(['old', 'recent']);
  });

  it('treats null expiredOnly as absent when olderThan is enabled', async () => {
    const res = await cleanup.handler({ expiredOnly: null, olderThan: '30d', dryRun: false }) as {
      candidates: { expired: number; stale: number; total: number };
      deleted: { entries: number };
    };
    expect(res.candidates).toMatchObject({ expired: 1, stale: 1, total: 2 });
    expect(res.deleted.entries).toBe(2);
    expect(await activeKeys()).toEqual(['recent']);
  });

  it('applies the namespace filter to stale and expired candidates', async () => {
    await storeEntry({ key: 'other-old', value: 'other', namespace: 'other', dbPath, generateEmbeddingFlag: false });
    await updateRows('UPDATE memory_entries SET updated_at = ? WHERE key = ?', [Date.now() - 31 * DAY_MS, 'other-old']);

    const res = await cleanup.handler({ olderThan: '30d', namespace: 'target', dryRun: false }) as {
      candidates: { expired: number; stale: number; total: number };
    };
    expect(res.candidates).toMatchObject({ expired: 1, stale: 1, total: 2 });
    expect(await activeKeys()).toEqual(['other-old', 'recent']);
  });

  it.each(['30', '-1d', 'abc', '0d', '', '10000h', '30D'])('rejects malformed duration %j without deleting rows', async (olderThan) => {
    await expect(cleanup.handler({ olderThan, dryRun: false }))
      .rejects.toThrow('olderThan must be a whole number from 1 to 9999 followed by h or d (e.g. "12h", "30d")');
    expect(await activeKeys()).toEqual(['expired', 'old', 'recent']);
  });
});
