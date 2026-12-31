import './helpers/isolated-policy-trust.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { anchorLogPath, policyTrustRoot, resolvePolicyDir } from '../src/services/policy-ledger-anchor.js';
import {
  authorizeMcpTool,
  autoMigratePolicyStateIfNeeded,
  classifyMcpTool,
  evaluatePolicyRequest,
  verifyPolicyLedger,
  withPolicyTransaction,
} from '../src/services/policy-runtime.js';

type LockOwner = Record<string, unknown>;

const roots: string[] = [];
const extraDirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  delete process.env.RUFLO_POLICY_LOCK_STALE_MS;
  delete process.env.RUFLO_POLICY_DIR;
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const root of roots.splice(0)) {
    try {
      const id = createHash('sha256').update(realpathSync(root)).digest('hex');
      rmSync(join(policyTrustRoot(), id), { recursive: true, force: true });
    } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  }
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid!;
  await new Promise((r) => child.once('exit', r));
  return pid;
}

function livePid(): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  children.push(child);
  return child.pid!;
}

async function setup(): Promise<{ root: string; lock: string; owner: LockOwner }> {
  const root = mkdtempSync(join(tmpdir(), 'ruflo-policy-5123-'));
  mkdirSync(join(root, '.claude-flow'), { recursive: true });
  roots.push(root);
  await autoMigratePolicyStateIfNeeded(root);
  const lock = join(resolvePolicyDir(root), 'state.lock');
  let written = '';
  await withPolicyTransaction(root, () => {
    written = readFileSync(lock, 'utf8');
  });
  return { root, lock, owner: JSON.parse(written) as LockOwner };
}

function plantAgedLock(lock: string, content: string, ageMs: number): void {
  writeFileSync(lock, content);
  const mtime = (Date.now() - ageMs) / 1000;
  utimesSync(lock, mtime, mtime);
}

function authorizeRead(root: string) {
  return authorizeMcpTool(
    'memory_retrieve',
    { key: 'k', namespace: 'default' },
    { projectRoot: root },
    classifyMcpTool('memory_retrieve'),
  );
}

describe('#5123 opt-in foreign policy lock reclamation & RUFLO_POLICY_DIR', () => {
  it('default (RUFLO_POLICY_LOCK_STALE_MS unset) preserves fail-closed behavior on 2-day-old foreign locks', async () => {
    const { root, lock, owner } = await setup();
    const content = JSON.stringify({ ...owner, pid: await deadPid(), host: 'terminated-container-1' });
    plantAgedLock(lock, content, 2 * 24 * 60 * 60 * 1000);

    await expect(authorizeRead(root)).rejects.toThrow(/policy-state-lock-timeout: lock is held by pid \d+ on host terminated-container-1/);
    expect(readFileSync(lock, 'utf8')).toBe(content);
  }, 15_000);

  it('reclaims aged foreign-host, foreign-boot, foreign-pidns, and legacy locks when RUFLO_POLICY_LOCK_STALE_MS is set', async () => {
    process.env.RUFLO_POLICY_LOCK_STALE_MS = '5000';
    const { root, lock, owner } = await setup();
    const dead = await deadPid();

    const foreignPayloads: Array<[string, LockOwner]> = [
      ['foreign-host', { ...owner, pid: dead, host: 'old-pod.cluster.local' }],
      ['foreign-boot', { ...owner, pid: dead, boot: '00000000-0000-0000-0000-000000000000' }],
      ['foreign-pidns', { ...owner, pid: dead, pidns: 'pid:[123456789]' }],
      ['legacy-format', { pid: dead, acquiredAt: Date.now() - 60_000 }],
    ];

    for (const [label, payload] of foreignPayloads) {
      plantAgedLock(lock, JSON.stringify(payload), 60_000);
      const started = Date.now();
      const decision = await authorizeRead(root);
      expect(decision.enforcedOutcome, label).toBe('allowed');
      expect(Date.now() - started, `${label} took too long`).toBeLessThan(1_000);
      expect(existsSync(lock), `${label} lock left behind`).toBe(false);
    }
  }, 15_000);

  it('does not reclaim a young foreign lock that has not exceeded RUFLO_POLICY_LOCK_STALE_MS', async () => {
    process.env.RUFLO_POLICY_LOCK_STALE_MS = '60000';
    const { root, lock, owner } = await setup();
    const content = JSON.stringify({ ...owner, pid: await deadPid(), host: 'active-peer-pod' });
    writeFileSync(lock, content);

    await expect(authorizeRead(root)).rejects.toThrow(/policy-state-lock-timeout/);
    expect(readFileSync(lock, 'utf8')).toBe(content);
  }, 15_000);

  it('never reclaims a live local owner or non-regular symlink even when aged past RUFLO_POLICY_LOCK_STALE_MS', async () => {
    process.env.RUFLO_POLICY_LOCK_STALE_MS = '1000';
    const { root, lock, owner } = await setup();

    const liveContent = JSON.stringify({ ...owner, pid: livePid() });
    plantAgedLock(lock, liveContent, 2 * 24 * 60 * 60 * 1000);
    const liveErr = await authorizeRead(root).then(() => undefined, (e: unknown) => e as Error);
    expect(liveErr?.message).toBe('policy-state-lock-timeout');
    expect(readFileSync(lock, 'utf8')).toBe(liveContent);
    rmSync(lock, { force: true });

    if (process.platform !== 'win32') {
      const target = join(root, 'outside-target');
      writeFileSync(target, 'keep');
      symlinkSync(target, lock);
      const started = Date.now();
      await expect(authorizeRead(root)).rejects.toThrow('policy-state-lock-error: lock path is not a regular file');
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(lstatSync(lock).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe('keep');
    }
  }, 15_000);

  it('fails closed when RUFLO_POLICY_LOCK_STALE_MS is invalid or lock JSON is unparsable', async () => {
    const { root, lock, owner } = await setup();
    const foreignContent = JSON.stringify({ ...owner, pid: await deadPid(), host: 'other-pod' });

    for (const bad of ['0', '-500', 'not-a-number']) {
      process.env.RUFLO_POLICY_LOCK_STALE_MS = bad;
      plantAgedLock(lock, foreignContent, 2 * 24 * 60 * 60 * 1000);
      await expect(authorizeRead(root), `bad staleMs=${bad}`).rejects.toThrow(/policy-state-lock-timeout/);
      expect(readFileSync(lock, 'utf8')).toBe(foreignContent);
    }

    process.env.RUFLO_POLICY_LOCK_STALE_MS = '1000';
    plantAgedLock(lock, '{"pid":', 2 * 24 * 60 * 60 * 1000);
    await expect(authorizeRead(root)).rejects.toThrow(/policy-state-lock-timeout/);
    expect(readFileSync(lock, 'utf8')).toBe('{"pid":');
  }, 30_000);

  it('RUFLO_POLICY_DIR stores state.json, ledger-anchors.json, and state.lock outside the shared project dir', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'ruflo-proj-5123-'));
    const customPolicyDir = mkdtempSync(join(tmpdir(), 'ruflo-policydir-5123-'));
    mkdirSync(join(projectRoot, '.claude-flow'), { recursive: true });
    roots.push(projectRoot);
    extraDirs.push(customPolicyDir);

    process.env.RUFLO_POLICY_DIR = customPolicyDir;

    await autoMigratePolicyStateIfNeeded(projectRoot);
    await evaluatePolicyRequest(
      { identity: { id: 'agent:1', type: 'agent' }, action: { type: 'code.read', resource: 'README.md' } },
      projectRoot,
    );
    const verified = await verifyPolicyLedger(projectRoot);

    expect(verified.valid).toBe(true);
    expect(verified.length).toBeGreaterThan(0);
    expect(existsSync(join(customPolicyDir, 'state.json'))).toBe(true);
    expect(existsSync(anchorLogPath(projectRoot))).toBe(true);
    expect(anchorLogPath(projectRoot)).toBe(join(customPolicyDir, 'ledger-anchors.json'));
    expect(existsSync(join(customPolicyDir, 'state.lock'))).toBe(false);
    expect(existsSync(join(projectRoot, '.claude-flow', 'policy'))).toBe(false);
  });

  it('fails closed on Linux when /proc identity (pidns or boot_id) is unavailable, even when aged past RUFLO_POLICY_LOCK_STALE_MS', async () => {
    if (process.platform !== 'linux') return;
    process.env.RUFLO_POLICY_LOCK_STALE_MS = '1000';
    const { root, lock, owner } = await setup();
    const liveContent = JSON.stringify({ ...owner, pid: livePid() });

    for (const missing of ['pidns', 'boot'] as const) {
      plantAgedLock(lock, liveContent, 2 * 24 * 60 * 60 * 1000);
      vi.resetModules();
      vi.doMock('node:fs', async () => {
        const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
        return {
          ...actual,
          readlinkSync: missing === 'pidns'
            ? ((p: Parameters<typeof actual.readlinkSync>[0], ...rest: unknown[]) => {
                if (String(p) === '/proc/self/ns/pid') throw new Error('EACCES');
                return actual.readlinkSync(p, ...(rest as []));
              })
            : actual.readlinkSync,
          readFileSync: missing === 'boot'
            ? ((p: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
                if (String(p) === '/proc/sys/kernel/random/boot_id') throw new Error('EACCES');
                return actual.readFileSync(p, ...(rest as []));
              })
            : actual.readFileSync,
        };
      });
      try {
        const fresh = await import('../src/services/policy-runtime.js');
        const err = await fresh.authorizeMcpTool(
          'memory_retrieve',
          { key: 'k', namespace: 'default' },
          { projectRoot: root },
          fresh.classifyMcpTool('memory_retrieve'),
        ).then(() => undefined, (e: unknown) => e as Error);
        expect(err?.message, `missing=${missing}`).toMatch(/policy-state-lock-timeout/);
        expect(readFileSync(lock, 'utf8'), `missing=${missing}`).toBe(liveContent);
      } finally {
        vi.doUnmock('node:fs');
        vi.resetModules();
      }
    }
  }, 25_000);
});
