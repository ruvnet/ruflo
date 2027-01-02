/**
 * Append-only journal beside `.claude-flow/neural/patterns.json` (#5698).
 *
 * Rewriting the whole patterns file to save one pattern costs O(bank size)
 * per hook call: at 5,000 patterns that is ~0.5 s and tens of MB, on the main
 * thread. Once the file is large, a flush appends only the changed patterns
 * and removed ids as one JSON line here (fsynced), and the full file is
 * rewritten only when the journal has grown to a fraction of it.
 *
 * Every read, append, fold and removal of the journal happens under the same
 * cooperating-writer lock as the patterns file, and every full write of the
 * patterns file folds the journal in and removes it. A reader always applies
 * the journal after the file, in order. A torn last line (crash mid-append)
 * is skipped.
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';

/** Below this patterns-file size a full rewrite is cheap; no journal is used. */
export const JOURNAL_MIN_FILE_BYTES = 1024 * 1024;
/** Fold once the journal reaches this fraction of the patterns file... */
export const JOURNAL_FOLD_RATIO = 0.25;
/** ...or this absolute size, whichever is smaller. */
export const JOURNAL_FOLD_MAX_BYTES = 8 * 1024 * 1024;

export interface JournalEntry<P> {
  /** Patterns written or replaced, in order. */
  u?: P[];
  /** Pattern ids removed. */
  d?: string[];
}

export function journalPathFor(patternsPath: string): string {
  return `${patternsPath}.journal`;
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Decide whether the next flush may append to the journal instead of
 * rewriting the patterns file. `entryBytes` is the size of the line to append.
 */
export function canAppendToJournal(patternsPath: string, entryBytes: number): boolean {
  const fileBytes = sizeOf(patternsPath);
  if (fileBytes < JOURNAL_MIN_FILE_BYTES) return false;
  const journalBytes = sizeOf(journalPathFor(patternsPath));
  const limit = Math.min(JOURNAL_FOLD_MAX_BYTES, fileBytes * JOURNAL_FOLD_RATIO);
  return journalBytes + entryBytes <= limit;
}

/**
 * Append one entry as a single line and fsync it. Throws on failure.
 *
 * The line starts with a line break (#5710): a crash during an earlier append
 * leaves a last line without one, and writing straight behind it would merge
 * this entry into that torn line, which replayJournal() then skips. The extra
 * break only adds an empty line, which replay ignores. writeSync() may write
 * fewer bytes than asked, so loop until the whole line is written; a call
 * that cannot make progress throws instead of reporting the save as done.
 */
export function appendJournal(patternsPath: string, line: string): void {
  const bytes = Buffer.from(`\n${line.trimEnd()}\n`);
  const fd = openSync(journalPathFor(patternsPath), 'a', 0o600);
  try {
    for (let done = 0; done < bytes.length; ) {
      const written = writeSync(fd, bytes, done, bytes.length - done);
      if (!(written > 0)) throw new Error(`pattern journal write made no progress (${done}/${bytes.length} bytes)`);
      done += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Apply the journal, in order, to `patterns` (id → pattern, insertion-ordered).
 * Returns the number of entries applied. Lines that do not parse are skipped:
 * a torn last line is the expected result of a crash during an append.
 */
export function replayJournal<P extends { id: string }>(patternsPath: string, patterns: Map<string, P>): number {
  const journal = journalPathFor(patternsPath);
  if (!existsSync(journal)) return 0;
  let text: string;
  try {
    text = readFileSync(journal, 'utf-8');
  } catch {
    return 0;
  }
  let applied = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: JournalEntry<P>;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    if (Array.isArray(entry.d)) {
      for (const id of entry.d) patterns.delete(id);
    }
    if (Array.isArray(entry.u)) {
      for (const pattern of entry.u) {
        if (pattern && typeof pattern.id === 'string') patterns.set(pattern.id, pattern);
      }
    }
    applied++;
  }
  return applied;
}

/** Remove the journal after its contents reached the patterns file. */
export function removeJournal(patternsPath: string): void {
  try {
    unlinkSync(journalPathFor(patternsPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
