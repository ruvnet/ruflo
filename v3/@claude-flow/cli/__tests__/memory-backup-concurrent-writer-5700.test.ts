/**
 * #5700: backupMemoryDb() ran better-sqlite3's online backup without a read
 * transaction. SQLite restarts that copy from the first page whenever another
 * connection writes between two steps, so a memory store in constant use was
 * never backed up (`memory backup` ran forever). In WAL mode the copy now
 * holds one snapshot and finishes while the writer keeps going.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { backupMemoryDb } from '../src/services/memory-backup.js';

let Database: any;
let haveNative = false;
try { Database = (await import('better-sqlite3')).default; haveNative = true; } catch { haveNative = false; }

describe.skipIf(!haveNative)('backupMemoryDb with a concurrent writer (#5700)', () => {
  it('finishes with the snapshot of its start while another connection writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'backup-5700-'));
    const dbPath = join(dir, 'memory.db');
    try {
      const seed = new Database(dbPath);
      seed.pragma('journal_mode = WAL');
      seed.exec('CREATE TABLE memory_entries (id INTEGER PRIMARY KEY, content)');
      const add = seed.prepare('INSERT INTO memory_entries (content) VALUES (randomblob(20000))');
      seed.transaction(() => { for (let i = 0; i < 1000; i++) add.run(); })(); // ~20 MB, many backup steps
      seed.close();

      // A second connection writes between every step of the copy.
      const writer = new Database(dbPath);
      const write = writer.prepare("INSERT INTO memory_entries (content) VALUES ('x')");
      let writes = 0;
      let running = true;
      const loop = () => { if (!running) return; write.run(); writes++; setImmediate(loop); };
      setImmediate(loop);

      const timeout = new Promise<'timeout'>((done) => setTimeout(() => done('timeout'), 15_000));
      const result = await Promise.race([backupMemoryDb({ dbPath, destDir: join(dir, 'out') }), timeout]);
      running = false;
      writer.close();

      expect(result).not.toBe('timeout');
      if (result === 'timeout') return;
      expect(result.backedUp).toBe(true);
      expect(writes).toBeGreaterThan(0);

      const copy = new Database(result.path, { readonly: true });
      expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
      const rows = copy.prepare('SELECT count(*) AS n FROM memory_entries').get().n;
      copy.close();
      expect(rows).toBeGreaterThanOrEqual(1000);
      expect(rows).toBeLessThan(1000 + writes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
