/**
 * #5724: a process killed while it held `.claude-flow/neural/patterns.json.lock`
 * left the (empty) lock directory forever. Every later save waited ~1 s per
 * lock, failed with ELOCKED, and hooks_post-edit still answered `recorded: true`.
 *
 * Now the owner records itself in the lock; a waiter takes the lock over only
 * when that owner is provably dead (or the lock is ownerless and old), a live
 * owner is never evicted, a repeat failure does not wait again, and a save
 * that did not happen is reported as not recorded.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

vi.mock('../src/memory/memory-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/memory/memory-bridge.js')>();
  return {
    ...actual,
    bridgeGenerateEmbedding: vi.fn(async () => null),
    bridgeRecordFeedback: vi.fn(async () => ({ success: true, controller: 'mock', updated: 1, stored: true })),
  };
});
vi.mock('../src/memory/memory-initializer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/memory/memory-initializer.js')>();
  return {
    ...actual,
    generateEmbedding: vi.fn(async () => ({
      embedding: [1, 0, 0], dimensions: 3, model: 'mock-deterministic', backend: 'mock' as const,
    })),
  };
});

import { withStatsFileLock, OWNERLESS_GRACE_MS } from '../src/memory/stats-file-lock.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'stats-lock-5724-'));
const live: ChildProcess[] = [];
let originalCwd: string;

function read(path: string): string | undefined {
  try { return readFileSync(path, 'utf8').trim(); } catch { return undefined; }
}
const PIDNS = (() => { try { return readlinkSync('/proc/self/ns/pid'); } catch { return undefined; } })();
const BOOT = read('/proc/sys/kernel/random/boot_id');

function owner(pid: number, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    pid, host: hostname(), platform: process.platform, pidns: PIDNS, boot: BOOT,
    nonce: `test-${pid}`, acquiredAt: 0, ...overrides,
  });
}

/** A lock directory as a killed (or live) owner leaves it. */
function plantLock(file: string, record?: string, old = true): string {
  const lock = `${file}.lock`;
  mkdirSync(lock, { recursive: true });
  if (record !== undefined) writeFileSync(join(lock, 'owner.json'), record);
  if (old) utimesSync(lock, new Date(0), new Date(0));
  return lock;
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  return Number(child.stdout.toString());
}

function livePid(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  live.push(child);
  return child.pid!;
}

function fileIn(name: string): string {
  const dir = join(SCRATCH, name);
  mkdirSync(dir, { recursive: true });
  return join(dir, 'patterns.json');
}

beforeAll(() => {
  originalCwd = process.cwd();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const child of live) child.kill();
  try { process.chdir(originalCwd); } catch { /* best effort */ }
  rmSync(SCRATCH, { recursive: true, force: true });
});

const linuxIdentity = process.platform !== 'linux' || (PIDNS !== undefined && BOOT !== undefined);

describe('withStatsFileLock owner recovery (#5724)', () => {
  it.runIf(linuxIdentity)('takes over a lock whose recorded owner is dead', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = fileIn('dead-owner');
    const lock = plantLock(file, owner(deadPid()));
    const started = performance.now();
    expect(withStatsFileLock(file, () => 'wrote')).toBe('wrote');
    expect(performance.now() - started).toBeLessThan(500);
    expect(existsSync(lock)).toBe(false);
    // Nothing is left aside: the stale directory was removed.
    expect(readdirSync(join(SCRATCH, 'dead-owner'))).toEqual([]);
  });

  it('records its owner while held and removes the lock afterwards', () => {
    const file = fileIn('own-record');
    let seen: Record<string, unknown> | undefined;
    withStatsFileLock(file, () => {
      seen = JSON.parse(readFileSync(`${file}.lock/owner.json`, 'utf8'));
    });
    expect(seen?.pid).toBe(process.pid);
    expect(seen?.host).toBe(hostname());
    expect(typeof seen?.nonce).toBe('string');
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it('never evicts a live owner, however old its lock looks, and does not wait twice', () => {
    const file = fileIn('live-owner');
    const record = owner(livePid());
    const lock = plantLock(file, record);
    expect(() => withStatsFileLock(file, () => 'no')).toThrow(/busy.*running process/);
    try { withStatsFileLock(file, () => 'no'); } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('ELOCKED');
      expect((error as Error).message).toContain(lock);
    }
    // The same stuck lock: the second failure is immediate, not another full wait.
    const started = performance.now();
    expect(() => withStatsFileLock(file, () => 'no')).toThrow(/busy/);
    expect(performance.now() - started).toBeLessThan(200);
    expect(read(join(lock, 'owner.json'))).toBe(record);
  });

  it('never steals a lock owned on another host', () => {
    const file = fileIn('foreign-owner');
    const record = owner(deadPid(), { host: 'some-other-host.invalid' });
    const lock = plantLock(file, record);
    expect(() => withStatsFileLock(file, () => 'no')).toThrow(/another host/);
    expect(read(join(lock, 'owner.json'))).toBe(record);
  });

  it('respects a fresh ownerless lock but recovers one older than the grace period', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = fileIn('ownerless');
    const lock = plantLock(file, undefined, false);
    expect(() => withStatsFileLock(file, () => 'no')).toThrow(/no owner record/);
    expect(existsSync(lock)).toBe(true);
    const old = new Date(Date.now() - OWNERLESS_GRACE_MS - 1_000);
    utimesSync(lock, old, old);
    expect(withStatsFileLock(file, () => 'wrote')).toBe('wrote');
    expect(existsSync(lock)).toBe(false);
  });

  it.runIf(linuxIdentity)('lets exactly one of several waiters recover a dead lock', async () => {
    const file = fileIn('race');
    plantLock(file, owner(deadPid()));
    // Transpile the lock module for the children: CI's Node 20 has no
    // --experimental-strip-types. It imports only node: builtins.
    const source = readFileSync(new URL('../src/memory/stats-file-lock.ts', import.meta.url), 'utf8');
    const compiled = join(SCRATCH, 'stats-file-lock.mjs');
    writeFileSync(compiled, ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText);
    const moduleUrl = pathToFileURL(compiled).href;
    const script = `
      const { withStatsFileLock } = await import(${JSON.stringify(moduleUrl)});
      const { appendFileSync } = await import('node:fs');
      console.warn = () => {};
      withStatsFileLock(${JSON.stringify(file)}, () => {
        appendFileSync(${JSON.stringify(`${file}.log`)}, 'in ' + process.pid + '\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        appendFileSync(${JSON.stringify(`${file}.log`)}, 'out ' + process.pid + '\\n');
      });`;
    const runs = Array.from({ length: 4 }, () => new Promise<{ code: number; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr!.on('data', (chunk) => { stderr += chunk; });
      child.on('close', (code) => resolve({ code: code ?? -1, stderr }));
    }));
    const results = await Promise.all(runs);
    expect(results.map((r) => r.code), results.map((r) => r.stderr).join('\n')).toEqual([0, 0, 0, 0]);
    // Critical sections never overlap: every "in" is followed by its own "out".
    const lines = readFileSync(`${file}.log`, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(8);
    for (let i = 0; i < lines.length; i += 2) {
      expect(lines[i + 1]).toBe(lines[i].replace('in', 'out'));
    }
    expect(existsSync(`${file}.lock`)).toBe(false);
  }, 20_000);
});

describe('hooks_post-edit reports an unsaved pattern as not recorded (#5724)', () => {
  it('answers recorded:false with the reason and the lock path', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const project = join(SCRATCH, 'project');
    mkdirSync(join(project, '.claude-flow', 'neural'), { recursive: true });
    process.chdir(project);
    const intel = await import('../src/memory/intelligence.js');
    intel.clearIntelligence();
    await intel.initializeIntelligence();
    const { hooksPostEdit } = await import('../src/mcp-tools/hooks-tools.js');

    const saved = await hooksPostEdit.handler({ filePath: 'src/before.ts', success: true }) as Record<string, unknown>;
    expect(saved.recorded).toBe(true);

    const lock = plantLock(join(process.cwd(), '.claude-flow', 'neural', 'patterns.json'), owner(livePid()));
    const blocked = await hooksPostEdit.handler({ filePath: 'src/locked.ts', success: true }) as Record<string, unknown>;
    expect(blocked.recorded).toBe(false);
    expect(blocked.persisted).toBe(false);
    expect(String(blocked.error)).toContain('patterns.json.lock');
    expect(String(blocked.error)).toMatch(/nothing was saved/);
    expect(existsSync(lock)).toBe(true);
  }, 30_000);
});
