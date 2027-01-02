/**
 * #5710: appendJournal() lost saves it had reported as done.
 *  1. After a crash cut off the last line, the next entry was written straight
 *     behind it, so both became one line that replayJournal() skipped.
 *  2. A short writeSync() was ignored, so a partly written line counted as saved.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fsState = vi.hoisted(() => ({ maxBytesPerWrite: Infinity, zeroWrites: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const writeSync = ((fd: number, data: Buffer | string, offset?: unknown, length?: unknown) => {
    if (fsState.zeroWrites) return 0;
    const buffer = typeof data === 'string' ? Buffer.from(data) : data;
    const start = typeof offset === 'number' && typeof data !== 'string' ? offset : 0;
    const want = typeof length === 'number' && typeof data !== 'string' ? length : buffer.length - start;
    return actual.writeSync(fd, buffer, start, Math.min(want, fsState.maxBytesPerWrite));
  }) as typeof actual.writeSync;
  return { ...actual, default: { ...actual, writeSync }, writeSync };
});

const { appendJournal, journalPathFor, replayJournal } = await import('../src/memory/pattern-journal.js');

const scratch = mkdtempSync(join(tmpdir(), 'pattern-journal-5710-'));
let n = 0;
const freshPath = () => join(scratch, `patterns-${n++}.json`);
const save = (path: string, id: string) => appendJournal(path, JSON.stringify({ u: [{ id }], d: [] }));
const readBack = (path: string) => {
  const all = new Map<string, { id: string }>();
  replayJournal(path, all);
  return [...all.keys()];
};

afterEach(() => {
  fsState.maxBytesPerWrite = Infinity;
  fsState.zeroWrites = false;
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('appendJournal (#5710)', () => {
  it('keeps the entries saved after a line a crash cut off', () => {
    const path = freshPath();
    save(path, 'a');
    appendFileSync(journalPathFor(path), '{"u":[{"i'); // killed mid-append of "b"
    save(path, 'c');
    save(path, 'd');
    expect(readBack(path)).toEqual(['a', 'c', 'd']);
  });

  it('writes the whole line when writeSync writes only part of it', () => {
    const path = freshPath();
    fsState.maxBytesPerWrite = 9;
    save(path, 'e');
    save(path, 'f');
    expect(readBack(path)).toEqual(['e', 'f']);
  });

  it('throws instead of reporting a save when no bytes can be written', () => {
    const path = freshPath();
    fsState.zeroWrites = true;
    expect(() => save(path, 'g')).toThrow(/no progress/);
  });
});
