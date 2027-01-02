/**
 * #5698: LocalReasoningBank.flushToDisk() re-read, merged and rewrote the whole
 * patterns.json to save one pattern — ~0.5 s and 55 MB per hook call at 5,000
 * patterns. Once the file is large, a flush now appends the change to a
 * journal beside it, and the full file is rewritten only when the journal has
 * grown to a fraction of it, or on an explicit flushPatterns().
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { JOURNAL_MIN_FILE_BYTES } from '../src/memory/pattern-journal.js';

const scratch = mkdtempSync(join(tmpdir(), 'pattern-journal-5698-'));
const neuralDir = join(scratch, '.claude-flow', 'neural');
const patternsPath = join(neuralDir, 'patterns.json');
const journalPath = `${patternsPath}.journal`;
let originalCwd: string;

const vector = (seed: number) => Array.from({ length: 384 }, (_, i) => Math.sin(seed * 31 + i) / 10);

function pattern(id: string, content: string, seed = 1) {
  const now = Date.now();
  return {
    id,
    type: 'test',
    embedding: vector(seed),
    content,
    confidence: 0.8,
    metadata: {},
    usageCount: 0,
    createdAt: now,
    lastUsedAt: now,
  };
}

/** Write a patterns.json large enough that flushes use the journal. */
function seedLargeBank(): number {
  const rows = [];
  let i = 0;
  let bytes = 0;
  while (bytes < JOURNAL_MIN_FILE_BYTES * 2) {
    rows.push(pattern(`seed-${i}`, `seed pattern ${i}`, i));
    bytes = JSON.stringify(rows).length;
    i++;
  }
  mkdirSync(neuralDir, { recursive: true });
  writeFileSync(patternsPath, JSON.stringify(rows));
  return rows.length;
}

const idsOnDisk = () => JSON.parse(readFileSync(patternsPath, 'utf-8')).map((p: { id: string }) => p.id) as string[];

async function reload() {
  const intel = await import('../src/memory/intelligence.js');
  intel.clearIntelligence();
  await intel.initializeIntelligence();
  return intel.getReasoningBank()!;
}

beforeAll(() => {
  originalCwd = process.cwd();
  process.chdir(scratch);
  mkdirSync(join(scratch, '.claude-flow'), { recursive: true });
});

afterAll(() => {
  process.chdir(originalCwd);
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(async () => {
  const intel = await import('../src/memory/intelligence.js');
  intel.clearIntelligence();
  rmSync(neuralDir, { recursive: true, force: true });
});

describe('patterns.json journal (#5698)', () => {
  it('keeps a small bank on the plain full write, with no journal', async () => {
    const bank = await reload();
    bank.store(pattern('small-a', 'small pattern A'));
    expect(bank.flushToDisk()).toBe(true);
    expect(idsOnDisk()).toContain('small-a');
    expect(existsSync(journalPath)).toBe(false);
  });

  it('saves one pattern of a large bank without rewriting patterns.json', async () => {
    const seeded = seedLargeBank();
    const before = readFileSync(patternsPath, 'utf-8');
    const bank = await reload();
    expect(bank.stats().size).toBe(seeded);

    bank.store(pattern('new-a', 'new pattern A', 9001));
    expect(bank.flushToDisk()).toBe(true);

    expect(readFileSync(patternsPath, 'utf-8')).toBe(before);
    const journalBytes = statSync(journalPath).size;
    expect(journalBytes).toBeLessThan(32 * 1024);
    expect(journalBytes).toBeLessThan(before.length / 20);

    const reloaded = await reload();
    expect(reloaded.get('new-a')?.content).toBe('new pattern A');
    expect(reloaded.stats().size).toBe(seeded + 1);
  });

  it('carries deletions through the journal', async () => {
    seedLargeBank();
    const bank = await reload();
    expect(bank.delete('seed-3')).toBe(true);
    expect(bank.flushToDisk()).toBe(true);
    expect(idsOnDisk()).toContain('seed-3'); // file not rewritten...

    const reloaded = await reload();
    expect(reloaded.get('seed-3')).toBeUndefined(); // ...but the delete holds
  });

  it('skips a torn last line left by a crash during an append', async () => {
    seedLargeBank();
    const bank = await reload();
    bank.store(pattern('kept', 'kept pattern', 42));
    expect(bank.flushToDisk()).toBe(true);
    appendFileSync(journalPath, '{"u":[{"id":"torn","conte');

    const reloaded = await reload();
    expect(reloaded.get('kept')).toBeDefined();
    expect(reloaded.get('torn')).toBeUndefined();
    expect(readdirSync(neuralDir).some((name) => name.includes('.corrupt-'))).toBe(false);
  });

  it('keeps journaled patterns when another writer replaces patterns.json', async () => {
    const seeded = seedLargeBank();
    const bank = await reload();
    bank.store(pattern('journaled', 'journaled pattern', 77));
    expect(bank.flushToDisk()).toBe(true);

    // A writer that does not know the journal (an older CLI) rewrites the file.
    const rows = JSON.parse(readFileSync(patternsPath, 'utf-8'));
    rows.push(pattern('external', 'external pattern', 78));
    writeFileSync(patternsPath, JSON.stringify(rows));

    const reloaded = await reload();
    expect(reloaded.get('journaled')).toBeDefined();
    expect(reloaded.get('external')).toBeDefined();
    expect(reloaded.stats().size).toBe(seeded + 2);
  });

  it('flushPatterns() folds the journal into patterns.json and removes it', async () => {
    seedLargeBank();
    const intel = await import('../src/memory/intelligence.js');
    const bank = await reload();
    bank.store(pattern('fold-me', 'fold me', 5));
    expect(bank.flushToDisk()).toBe(true);
    expect(existsSync(journalPath)).toBe(true);

    expect(intel.flushPatterns()).toBe(true);
    expect(existsSync(journalPath)).toBe(false);
    expect(idsOnDisk()).toContain('fold-me');
    // The folded file is written without indentation.
    expect(readFileSync(patternsPath, 'utf-8').startsWith('[{"id"')).toBe(true);
  });

  it('folds on its own once the journal reaches a fraction of the file', async () => {
    seedLargeBank();
    const fileBytes = statSync(patternsPath).size;
    const bank = await reload();
    let folded = false;
    for (let i = 0; i < 400 && !folded; i++) {
      bank.store(pattern(`grow-${i}`, `growth pattern ${i}`, 1000 + i));
      expect(bank.flushToDisk()).toBe(true);
      folded = !existsSync(journalPath) && idsOnDisk().includes(`grow-${i}`);
      if (!folded) expect(statSync(journalPath).size).toBeLessThanOrEqual(fileBytes * 0.25);
    }
    expect(folded).toBe(true);
    expect(dirname(journalPath)).toBe(neuralDir);
  });
});
