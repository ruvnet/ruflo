import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// `memory init --force` lost or corrupted data in two ways:
//
// 1. It deleted memory.db but left memory.db-wal / -shm behind. The next native
//    open replayed that WAL into the fresh image: "database disk image is
//    malformed". The old rows were gone as well.
// 2. It then copied the fresh, empty store over .claude/memory.db, which can
//    hold the only copy of a legacy store, with no backup and no warning.
//
// Both now keep the previous files next to the store under a `.bak-<time>`
// name, so a reset can be undone.

const writes: string[] = [];
vi.mock('../src/output.js', () => {
  const spinner = { start: vi.fn(), succeed: vi.fn(), fail: vi.fn(), stop: vi.fn(), text: '' };
  const record = (s?: unknown) => { if (typeof s === 'string') writes.push(s); return s; };
  return {
    output: new Proxy({}, {
      get: (_t, prop) => (prop === 'createSpinner' ? () => spinner : vi.fn(record)),
    }),
  };
});

const require = createRequire(import.meta.url);
type Db = {
  prepare(sql: string): { get(...a: unknown[]): any; all(...a: unknown[]): any[] };
  pragma(sql: string, o?: { simple: boolean }): unknown;
  close(): void;
};
let Database: (new (p: string, o?: { readonly?: boolean }) => Db) | null = null;
try { Database = require('better-sqlite3'); } catch { /* native driver missing */ }

function backupsOf(dir: string, base: string): string[] {
  return readdirSync(dir).filter(f => f.startsWith(`${base}.bak-`) && !/-(wal|shm)$/.test(f));
}

/**
 * Leave a store the way a crashed native writer does: rows in an
 * un-checkpointed -wal, the process killed before it could close.
 */
function crashWithWal(dbPath: string, rows: number): boolean {
  const script = `
    const Database = require(${JSON.stringify(require.resolve('better-sqlite3'))});
    const db = new Database(${JSON.stringify(dbPath)});
    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 0');
    db.exec('CREATE TABLE crash_probe (id INTEGER PRIMARY KEY, body TEXT)');
    const insert = db.prepare('INSERT INTO crash_probe (body) VALUES (?)');
    for (let i = 0; i < ${rows}; i++) insert.run('x'.repeat(500) + i);
    process.kill(process.pid, 'SIGKILL');
  `;
  spawnSync(process.execPath, ['-e', script], { stdio: 'ignore' });
  return existsSync(`${dbPath}-wal`);
}

describe('memory init --force keeps the data it replaces', { timeout: 60_000 }, () => {
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ruflo-init-force-'));
    writes.length = 0;
    vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', join(dir, '.swarm'));
    vi.stubEnv('CLAUDE_FLOW_ENCRYPT_AT_REST', '0');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    // The command force-exits after init (#1428); keep the test worker alive.
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const { _resetMemoryRootCache } = await import('../src/memory/memory-initializer.js');
    _resetMemoryRootCache();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    const { _resetMemoryRootCache } = await import('../src/memory/memory-initializer.js');
    _resetMemoryRootCache();
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not replay a leftover WAL into the fresh store, and keeps the old rows', async () => {
    if (!Database) return; // native driver unavailable in this environment
    const { initializeMemoryDatabase } = await import('../src/memory/memory-initializer.js');
    const dbPath = join(dir, '.swarm', 'memory.db');

    expect((await initializeMemoryDatabase({ dbPath, migrate: false })).success).toBe(true);
    if (!crashWithWal(dbPath, 200)) return; // this platform checkpointed on kill

    const result = await initializeMemoryDatabase({ dbPath, force: true, migrate: false });
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);

    // The fresh store opens natively and holds none of the old rows.
    const fresh = new Database(dbPath);
    try {
      expect(fresh.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(fresh.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'crash_probe'").get().n).toBe(0);
      expect(fresh.prepare('SELECT COUNT(*) AS n FROM memory_entries').get().n).toBe(0);
    } finally {
      fresh.close();
    }

    // The replaced store, WAL included, is kept beside it.
    const kept = backupsOf(join(dir, '.swarm'), 'memory.db');
    expect(kept).toHaveLength(1);
    const old = new Database(join(dir, '.swarm', kept[0]), { readonly: true });
    try {
      expect(old.prepare('SELECT COUNT(*) AS n FROM crash_probe').get().n).toBe(200);
    } finally {
      old.close();
    }
  });

  it('keeps an existing .claude/memory.db instead of overwriting it with the empty store', async () => {
    const { initializeMemoryDatabase, storeEntry, listEntries } = await import('../src/memory/memory-initializer.js');
    const { memoryCommand } = await import('../src/commands/memory.js');
    const legacy = join(dir, '.claude', 'memory.db');
    mkdirSync(join(dir, '.claude'), { recursive: true });
    expect((await initializeMemoryDatabase({ dbPath: legacy, migrate: false })).success).toBe(true);
    expect((await storeEntry({ dbPath: legacy, key: 'old-note', value: 'legacy note', generateEmbeddingFlag: false })).success).toBe(true);

    const init = memoryCommand.subcommands!.find(c => c.name === 'init')!;
    const result = await init.action!({
      flags: { path: join(dir, '.swarm', 'memory.db'), force: true, verify: false }, args: [], interactive: false,
    } as never);
    expect(result).toMatchObject({ success: true });

    // The sync still refreshes .claude/memory.db with the new store...
    expect((await listEntries({ dbPath: legacy })).total).toBe(0);
    // ...but the copy it replaced, with its row, is kept and reported.
    const kept = backupsOf(join(dir, '.claude'), 'memory.db');
    expect(kept).toHaveLength(1);
    const old = await listEntries({ dbPath: join(dir, '.claude', kept[0]) });
    expect(old.entries.map(e => e.key)).toEqual(['old-note']);
    expect(writes.some(w => w.includes(kept[0]))).toBe(true);
  });

  it('does not move aside the store it just created when --path is .claude/memory.db', async () => {
    const { listEntries } = await import('../src/memory/memory-initializer.js');
    const { memoryCommand } = await import('../src/commands/memory.js');
    const target = join(dir, '.claude', 'memory.db');

    const init = memoryCommand.subcommands!.find(c => c.name === 'init')!;
    for (let i = 0; i < 2; i++) {
      const result = await init.action!({
        flags: { path: target, force: true, verify: false }, args: [], interactive: false,
      } as never);
      expect(result).toMatchObject({ success: true });
    }

    expect((await listEntries({ dbPath: target })).success).toBe(true);
    // One backup, from the second --force replacing the first store; the sync
    // step itself must not move the store it is supposed to copy.
    expect(backupsOf(join(dir, '.claude'), 'memory.db')).toHaveLength(1);
  });
});
