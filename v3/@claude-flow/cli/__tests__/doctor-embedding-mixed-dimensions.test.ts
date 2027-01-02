/**
 * `doctor --component memory` warns when stored vectors have more
 * than one size. Search scores a vector of another size as 0, so those rows
 * are never returned; full coverage alone used to report pass.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { doctorCommand } from '../src/commands/doctor.js';
import { _resetMemoryRootCache } from '../src/memory/memory-initializer.js';

type HealthCheck = { name: string; status: 'pass' | 'warn' | 'fail'; message: string; fix?: string };

const ORIGINAL_CWD = process.cwd();
let workdir: string;

async function coverage(): Promise<HealthCheck | undefined> {
  const ctx = {
    flags: { component: 'memory' },
    args: [],
    config: {} as Record<string, unknown>,
  } as unknown as Parameters<NonNullable<typeof doctorCommand.action>>[0];
  const result = await doctorCommand.action!(ctx);
  const results = (result.data as { results: HealthCheck[] }).results;
  return results.find((r) => r.name === 'Memory Embedding Coverage');
}

async function plant(rows: Array<{ dims: number | null }>) {
  const Database = (await import('better-sqlite3')).default as any;
  mkdirSync(join(workdir, '.swarm'), { recursive: true });
  const db = new Database(join(workdir, '.swarm', 'memory.db'));
  db.exec('CREATE TABLE memory_entries (id INTEGER PRIMARY KEY, content TEXT, embedding TEXT, embedding_dimensions INTEGER)');
  const insert = db.prepare('INSERT INTO memory_entries (content, embedding, embedding_dimensions) VALUES (?, ?, ?)');
  rows.forEach((r, i) => {
    const n = r.dims ?? 384;
    insert.run(`row ${i}`, JSON.stringify(Array.from({ length: n }, () => 0.1)), r.dims);
  });
  db.close();
}

describe('doctor --component memory: mixed vector sizes', () => {
  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), 'doctor-embdims-'));
    vi.stubEnv('HOME', workdir);
    vi.stubEnv('CLAUDE_FLOW_DB_PATH', join(workdir, '.swarm', 'memory.db'));
    process.chdir(workdir);
    _resetMemoryRootCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.chdir(ORIGINAL_CWD);
    _resetMemoryRootCache();
    try { rmSync(workdir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('warns and counts each size when two embedders wrote to the store', async () => {
    await plant([{ dims: 384 }, { dims: 384 }, { dims: 384 }, { dims: 128 }]);
    const check = await coverage();
    expect(check?.status).toBe('warn');
    expect(check?.message).toContain('3 rows × 384-dim');
    expect(check?.message).toContain('1 rows × 128-dim');
    expect(check?.fix).toMatch(/--upsert/);
  }, 20000);

  it('passes when every vector has the same size', async () => {
    await plant([{ dims: 384 }, { dims: 384 }]);
    const check = await coverage();
    expect(check?.status).toBe('pass');
  }, 20000);

  it('ignores rows with no recorded size', async () => {
    await plant([{ dims: 384 }, { dims: null }]);
    const check = await coverage();
    expect(check?.status).toBe('pass');
  }, 20000);
});
