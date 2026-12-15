/**
 * Every SqlJsBackend handle keeps a whole copy of the database in memory and
 * used to write that copy over the file on every persist (each 5 s and at
 * shutdown), changed or not. Two handles on one file — or a read-only handle
 * left open — erased each other's writes: whichever persisted last won.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { SqlJsBackend } from './sqljs-backend.js';
import { createDefaultEntry } from './types.js';

const wasmPath = createRequire(import.meta.url).resolve('sql.js/dist/sql-wasm.wasm');
let dir: string;
let dbPath: string;

const open = async () => {
  const b = new SqlJsBackend({ databasePath: dbPath, autoPersistInterval: 0, wasmPath });
  await b.initialize();
  return b;
};
const entry = (key: string) => createDefaultEntry({ key, content: `content ${key}`, namespace: 'n' });
const keys = async (b: SqlJsBackend) =>
  (await b.query({ type: 'exact', namespace: 'n', limit: 50 } as any)).map(e => e.key).sort();
async function keysOnDisk(): Promise<string[]> {
  const b = await open();
  const k = await keys(b);
  await b.shutdown();
  return k;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqljs-shared-'));
  dbPath = path.join(dir, 'memory.db');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('SqlJsBackend handles that share one file', () => {
  it('keeps the writes of both handles', async () => {
    const a = await open();
    const b = await open();
    await a.store(entry('fromA'));
    await b.store(entry('fromB'));
    await a.shutdown();
    await b.shutdown();
    expect(await keysOnDisk()).toEqual(['fromA', 'fromB']);
  });

  it('does not let a handle that wrote nothing undo another handle', async () => {
    const seed = await open();
    await seed.store(entry('r0'));
    await seed.shutdown();

    const reader = await open();
    expect(await keys(reader)).toEqual(['r0']);
    const writer = await open();
    await writer.store(entry('w1'));
    await writer.shutdown();
    await reader.shutdown();
    expect(await keysOnDisk()).toEqual(['r0', 'w1']);
  });

  it('applies a delete without bringing back what the other handle wrote or deleted', async () => {
    const seed = await open();
    await seed.store(entry('r0'));
    await seed.store(entry('r1'));
    await seed.shutdown();

    const a = await open();
    const b = await open();
    const r0 = (await a.getByKey('n', 'r0'))!;
    await a.delete(r0.id);
    await b.store(entry('b1'));
    await a.shutdown();
    await b.shutdown();
    expect(await keysOnDisk()).toEqual(['b1', 'r1']);
  });

  it('sees the other handle\'s writes after its own persist', async () => {
    const a = await open();
    const b = await open();
    await a.store(entry('a1'));
    await a.persist();
    await b.store(entry('b1'));
    await b.persist();
    expect(await keys(b)).toEqual(['a1', 'b1']);
    await a.shutdown();
    await b.shutdown();
  });

  it('leaves the file as it is when its writes cannot be applied to it', async () => {
    const a = await open();
    await a.store(entry('a1'));
    const garbage = Buffer.alloc(4096, 7);
    fs.writeFileSync(dbPath, garbage);
    await expect(a.persist()).rejects.toThrow(/left as it is/);
    expect(fs.readFileSync(dbPath)).toEqual(garbage);
  });
});
