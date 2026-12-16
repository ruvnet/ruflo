/**
 * RvfBackend used to stop loading at the first entry it could not parse (or
 * start empty on a bad header, a truncated file or a non-RVF file) without a
 * word, and the next persist replaced the file with what it had loaded: one
 * damaged byte lost every entry after it, permanently.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RvfBackend } from './rvf-backend.js';
import { createDefaultEntry } from './types.js';

// Lets a test make the copy-aside write fail; every other write is real.
const fsFail = vi.hoisted(() => ({ copy: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const writeFile = (async (target: unknown, ...rest: unknown[]) => {
    if (fsFail.copy && String(target).includes('.corrupt-')) {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    }
    return (real.writeFile as (...a: unknown[]) => Promise<void>)(target, ...rest);
  }) as typeof real.writeFile;
  return { ...real, writeFile, default: { ...real, writeFile } };
});

const DIM = 4;
let dir: string;
let dbPath: string;
let warn: ReturnType<typeof vi.spyOn>;

const open = async () => {
  const b = new RvfBackend({ databasePath: dbPath, dimensions: DIM, autoPersistInterval: 0 });
  await b.initialize();
  return b;
};
const entry = (key: string, i: number) => ({
  ...createDefaultEntry({ key, content: `content ${key}`, namespace: 'ns' }),
  embedding: new Float32Array([1, i, i * i, 1 / (i + 1)]),
});
const keys = async (b: RvfBackend) =>
  (await b.query({ type: 'exact', namespace: 'ns', limit: 50 } as any)).map(e => e.key).sort();
const copies = () => fs.readdirSync(dir).filter(f => f.startsWith('memory.rvf.corrupt-'));

async function seed(n = 5): Promise<Buffer> {
  const b = await open();
  for (let i = 0; i < n; i++) await b.store(entry(`r${i}`, i));
  await b.shutdown();
  return fs.readFileSync(dbPath);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rvf-corrupt-'));
  dbPath = path.join(dir, 'memory.rvf');
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  fsFail.copy = false;
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('RvfBackend keeps what it cannot load', () => {
  it('skips one damaged entry, keeps the rest, and copies the original aside', async () => {
    const original = await seed();
    const damaged = Buffer.from(original);
    damaged[damaged.indexOf(Buffer.from('"key":"r2"'))] = 0;
    fs.writeFileSync(dbPath, damaged);

    const b = await open();
    expect(await keys(b)).toEqual(['r0', 'r1', 'r3', 'r4']);
    await b.store(entry('new', 9));
    await b.shutdown();

    const again = await open();
    expect(await keys(again)).toEqual(['new', 'r0', 'r1', 'r3', 'r4']);
    await again.shutdown();
    expect(copies()).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, copies()[0]))).toEqual(damaged);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 damaged entry'));
  });

  it('still reads the entries when only the header is damaged', async () => {
    const original = await seed();
    const damaged = Buffer.from(original);
    damaged[damaged.indexOf(Buffer.from('"entryCount"'))] = 0;
    fs.writeFileSync(dbPath, damaged);

    const b = await open();
    expect(await keys(b)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4']);
    await b.shutdown();
    expect(copies()).toHaveLength(1);
  });

  it('keeps the entries before a truncation and the full original bytes', async () => {
    const original = await seed();
    fs.writeFileSync(dbPath, original.subarray(0, original.length - 10));

    const b = await open();
    expect(await keys(b)).toEqual(['r0', 'r1', 'r2', 'r3']);
    await b.store(entry('new', 9));
    await b.shutdown();
    expect(fs.readFileSync(path.join(dir, copies()[0]))).toEqual(original.subarray(0, original.length - 10));
  });

  it('copies a file that is not RVF at all before the first persist replaces it', async () => {
    const sqlite = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(200, 7)]);
    fs.writeFileSync(dbPath, sqlite);

    const b = await open();
    expect(await b.count()).toBe(0);
    await b.store(entry('new', 1));
    await b.shutdown();
    expect(copies()).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, copies()[0]))).toEqual(sqlite);
  });

  it('refuses to open, and leaves the file as it is, when the copy cannot be made', async () => {
    const damaged = Buffer.from(await seed());
    damaged[damaged.indexOf(Buffer.from('"key":"r2"'))] = 0;
    fs.writeFileSync(dbPath, damaged);
    fsFail.copy = true;

    await expect(open()).rejects.toThrow(/could not be copied aside/);
    expect(fs.readFileSync(dbPath)).toEqual(damaged);
  });

  it('does not open an unreadable store as an empty one', async () => {
    fs.mkdirSync(dbPath); // readFile fails (EISDIR)
    await expect(open()).rejects.toThrow();
  });

  it('makes no copy and no warning for a clean file or an empty one', async () => {
    await seed();
    (await open()).shutdown();
    fs.writeFileSync(path.join(dir, 'empty.rvf'), '');
    const empty = new RvfBackend({ databasePath: path.join(dir, 'empty.rvf'), dimensions: DIM, autoPersistInterval: 0 });
    await empty.initialize();
    await empty.shutdown();
    expect(fs.readdirSync(dir).filter(f => f.includes('.corrupt-'))).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
