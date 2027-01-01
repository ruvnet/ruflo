/**
 * #5664: with the native bridge off, a save through a symlinked memory.db
 * replaced the link with a regular file (the atomic write renamed its temp
 * file over the link). From then on the link and its target were two separate
 * stores, both reporting success, and they took two different locks.
 *
 * Now a link to an existing database writes through to its target and shares
 * its lock; a link to anything that is not a database is refused, never
 * overwritten.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveDbWriteTarget } from '../src/fs-secure.js';
import {
  initializeMemoryDatabase,
  storeEntry,
  listEntries,
  withMemoryDbLock,
} from '../src/memory/memory-initializer.js';

const symlinksWork = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'symlink-probe-'));
  try {
    fs.writeFileSync(path.join(d, 't'), '');
    fs.symlinkSync(path.join(d, 't'), path.join(d, 'l'));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
})();

let tmp: string;
let prevBridge: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'db-symlink-5664-'));
  prevBridge = process.env.CLAUDE_FLOW_DISABLE_BRIDGE;
  process.env.CLAUDE_FLOW_DISABLE_BRIDGE = '1';
});

afterEach(() => {
  if (prevBridge === undefined) delete process.env.CLAUDE_FLOW_DISABLE_BRIDGE;
  else process.env.CLAUDE_FLOW_DISABLE_BRIDGE = prevBridge;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
});

describe.skipIf(!symlinksWork)('memory.db behind a symlink (#5664)', () => {
  it('saves through the link land in the shared file and the link survives', async () => {
    const shared = path.join(tmp, 'shared', 'store.db');
    fs.mkdirSync(path.dirname(shared));
    expect((await initializeMemoryDatabase({ dbPath: shared, force: true, migrate: false })).success).toBe(true);
    const link = path.join(tmp, 'link.db');
    fs.symlinkSync(shared, link);

    const store = (dbPath: string, key: string) =>
      storeEntry({ key, value: `value ${key}`, namespace: 'notes', generateEmbeddingFlag: false, dbPath });
    expect((await store(shared, 'first')).success).toBe(true);
    expect((await store(link, 'second')).success).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect((await store(shared, 'third')).success).toBe(true);

    const keys = async (dbPath: string) =>
      (await listEntries({ namespace: 'notes', limit: 100, dbPath })).entries.map((e) => e.key).sort();
    expect(await keys(shared)).toEqual(['first', 'second', 'third']);
    expect(await keys(link)).toEqual(['first', 'second', 'third']);
  });

  it('the link and its target take the same lock', async () => {
    const real = path.join(tmp, 'real.db');
    fs.writeFileSync(real, '');
    const link = path.join(tmp, 'link.db');
    fs.symlinkSync(real, link);
    const seen: Array<[boolean, boolean]> = [];
    await withMemoryDbLock(link, async () => {
      // Held through the link: the lock file must sit next to the real file.
      seen.push([fs.existsSync(`${fs.realpathSync(real)}.lock`), fs.existsSync(`${link}.lock`)]);
    });
    expect(seen).toEqual([[true, false]]);
  });

  it('resolveDbWriteTarget follows a link to a database and refuses anything else', () => {
    const db = path.join(tmp, 'a.db');
    fs.writeFileSync(db, Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(84)]));
    const toDb = path.join(tmp, 'to-db');
    fs.symlinkSync(db, toDb);
    expect(resolveDbWriteTarget(toDb)).toBe(fs.realpathSync(db));

    const empty = path.join(tmp, 'empty');
    fs.writeFileSync(empty, '');
    const toEmpty = path.join(tmp, 'to-empty');
    fs.symlinkSync(empty, toEmpty);
    expect(resolveDbWriteTarget(toEmpty)).toBe(fs.realpathSync(empty));

    const notes = path.join(tmp, 'notes.txt');
    fs.writeFileSync(notes, 'keep me');
    const toNotes = path.join(tmp, 'to-notes');
    fs.symlinkSync(notes, toNotes);
    expect(() => resolveDbWriteTarget(toNotes)).toThrow(/not a memory database/);

    const dangling = path.join(tmp, 'dangling');
    fs.symlinkSync(path.join(tmp, 'missing.db'), dangling);
    expect(() => resolveDbWriteTarget(dangling)).toThrow(/missing file/);

    const plain = path.join(tmp, 'plain.db');
    expect(resolveDbWriteTarget(plain)).toBe(plain);
    fs.writeFileSync(plain, 'x');
    expect(resolveDbWriteTarget(plain)).toBe(plain);
  });

  it('a store through a link to a non-database file fails and leaves the file untouched', async () => {
    const notes = path.join(tmp, 'notes.txt');
    fs.writeFileSync(notes, 'keep me');
    const link = path.join(tmp, 'memory.db');
    fs.symlinkSync(notes, link);
    const r = await storeEntry({ key: 'k', value: 'v', namespace: 'notes', generateEmbeddingFlag: false, dbPath: link })
      .catch((e: Error) => ({ success: false, error: e.message }));
    expect(r.success).toBe(false);
    expect(fs.readFileSync(notes, 'utf8')).toBe('keep me');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });
});
