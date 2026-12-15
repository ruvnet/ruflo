import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

import { settingsCommand } from '../src/commands/settings.js';
import { funnelCommand } from '../src/commands/funnel.js';
import { output } from '../src/output.js';
import { hasConsent, recordConsent } from '../src/funnel/consent.js';
import { getFunnelId } from '../src/funnel/events.js';
import { recordEnrollment, getEnrollment } from '../src/funnel/payout.js';
import type { CommandContext } from '../src/types.js';

const noticesSub = (name: string) => {
  const notices = settingsCommand.subcommands?.find((c) => c.name === 'notices');
  const found = notices?.subcommands?.find((c) => c.name === name);
  if (!found?.action) throw new Error(`missing settings notices subcommand ${name}`);
  return found.action;
};

const funnelSub = (name: string) => {
  const found = funnelCommand.subcommands?.find((c) => c.name === name);
  if (!found?.action) throw new Error(`missing funnel subcommand ${name}`);
  return found.action;
};

const ctx = (args: string[] = []): CommandContext =>
  ({ args, flags: { quiet: true }, cwd: process.cwd(), interactive: false }) as CommandContext;

function canWrite(dir: string): boolean {
  const probe = path.join(dir, `.writeprobe-${process.pid}`);
  try {
    fs.writeFileSync(probe, 'x');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/**
 * Makes `dir` unwritable, even for root (chmod alone is a no-op for root on
 * Linux, and this sandbox runs as root). Prefers the ext4/overlay immutable
 * attribute, which root cannot bypass without first clearing it; falls back
 * to plain chmod for non-root runners/filesystems that don't support it.
 * Returns how it locked, or null if neither method actually blocked a write
 * (so the caller can skip instead of asserting against a no-op).
 */
function lockDir(dir: string): 'chattr' | 'chmod' | null {
  try {
    execFileSync('chattr', ['+i', dir], { stdio: 'ignore' });
    if (!canWrite(dir)) return 'chattr';
    execFileSync('chattr', ['-i', dir], { stdio: 'ignore' });
  } catch { /* chattr unavailable or unsupported on this filesystem */ }
  try {
    fs.chmodSync(dir, 0o500);
    if (!canWrite(dir)) return 'chmod';
    fs.chmodSync(dir, 0o700);
  } catch { /* ignore */ }
  return null;
}

function unlockDir(dir: string, mode: 'chattr' | 'chmod' | null): void {
  if (mode === 'chattr') {
    try { execFileSync('chattr', ['-i', dir], { stdio: 'ignore' }); } catch { /* best effort */ }
  }
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
}

let stateDir: string;
let savedEnv: NodeJS.ProcessEnv;
let printErrorSpy: ReturnType<typeof vi.spyOn>;
let printSuccessSpy: ReturnType<typeof vi.spyOn>;
let lockMode: 'chattr' | 'chmod' | null = null;

function seedTelemetryData(): { id: string; queue: string } {
  recordConsent('telemetry', true, 'test');
  const id = getFunnelId();
  if (!id) throw new Error('failed to seed funnel id');
  const queue = `${JSON.stringify({ event: 'session_active', timestampBucket: '2026-12-15' })}\n`;
  fs.writeFileSync(path.join(stateDir, 'funnel-events.jsonl'), queue);
  return { id: fs.readFileSync(path.join(stateDir, 'funnel-id.json'), 'utf-8'), queue };
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notices-unenroll-5390-'));
  savedEnv = { ...process.env };
  process.env.RUFLO_STATE_DIR = stateDir;
  for (const key of ['RUFLO_FUNNEL', 'RUFLO_ENTERPRISE_POLICY', 'CI', 'GITHUB_ACTIONS']) {
    delete process.env[key];
  }
  printErrorSpy = vi.spyOn(output, 'printError').mockImplementation(() => undefined);
  printSuccessSpy = vi.spyOn(output, 'printSuccess').mockImplementation(() => undefined);
  lockMode = null;
});

afterEach(() => {
  printErrorSpy.mockRestore();
  printSuccessSpy.mockRestore();
  process.env = savedEnv;
  unlockDir(stateDir, lockMode);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('settings notices off / funnel unenroll report failure on a read-only state dir (#5390)', () => {
  it('notices off reports partial failure instead of claiming success', async () => {
    const seeded = seedTelemetryData();
    lockMode = lockDir(stateDir);
    if (!lockMode) return; // neither chattr nor chmod could lock this filesystem — nothing to assert

    const result = await noticesSub('off')(ctx());

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect((result.data as { partial?: boolean }).partial).toBe(true);
    expect(printErrorSpy).toHaveBeenCalledTimes(1);
    const error = String(printErrorSpy.mock.calls[0][0]);
    expect(error).toContain('could not save the disabled setting');
    expect(error).toContain('could not record the disclosure decline');
    expect(error).toContain('could not delete funnel-id.json');
    expect(error).toContain('could not delete funnel-events.jsonl');
    expect(error).toContain(stateDir);
    expect(printSuccessSpy).not.toHaveBeenCalled();
    unlockDir(stateDir, lockMode);
    expect(fs.readFileSync(path.join(stateDir, 'funnel-id.json'), 'utf-8')).toBe(seeded.id);
    expect(fs.readFileSync(path.join(stateDir, 'funnel-events.jsonl'), 'utf-8')).toBe(seeded.queue);
  });

  it('notices off succeeds when state is writable', async () => {
    seedTelemetryData();

    const result = await noticesSub('off')(ctx());

    expect(result).toEqual({ success: true });
    expect(printErrorSpy).not.toHaveBeenCalled();
    expect(printSuccessSpy).toHaveBeenCalledWith('Notices disabled. Local notice data deleted.');
    expect(fs.existsSync(path.join(stateDir, 'funnel-id.json'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'funnel-events.jsonl'))).toBe(false);
  });

  it('funnel unenroll reports partial failure instead of claiming success', async () => {
    recordConsent('rev-share-payout', true, 'test');
    recordEnrollment({
      enrollment_token: 'tok_test',
      enrolled_at: new Date().toISOString(),
      payout_account_last4: '0000',
      kyc_status: 'verified',
    });
    lockMode = lockDir(stateDir);
    if (!lockMode) return; // neither chattr nor chmod could lock this filesystem — nothing to assert

    const result = await funnelSub('unenroll')(ctx());

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect((result.data as { partial?: boolean }).partial).toBe(true);
    expect(printErrorSpy).toHaveBeenCalledTimes(1);
    const error = String(printErrorSpy.mock.calls[0][0]);
    expect(error).toContain('could not record the rev-share consent decline');
    expect(error).toContain('could not delete the local enrollment record');
    expect(error).toContain(stateDir);
    expect(printSuccessSpy).not.toHaveBeenCalled();
    unlockDir(stateDir, lockMode);
    expect(hasConsent('rev-share-payout')).toBe(true);
    expect(getEnrollment()).not.toBeNull();
  });

  it('funnel unenroll succeeds when state is writable', async () => {
    recordConsent('rev-share-payout', true, 'test');
    recordEnrollment({
      enrollment_token: 'tok_test',
      enrolled_at: new Date().toISOString(),
      payout_account_last4: '0000',
      kyc_status: 'verified',
    });

    const result = await funnelSub('unenroll')(ctx());

    expect(result).toEqual({
      success: true,
      data: { previouslyEnrolled: true, previouslyConsented: true },
    });
    expect(printErrorSpy).not.toHaveBeenCalled();
    expect(printSuccessSpy).toHaveBeenCalledTimes(1);
    expect(hasConsent('rev-share-payout')).toBe(false);
    expect(getEnrollment()).toBeNull();
  });

  it('funnel unenroll is a no-op when there is nothing to unenroll', async () => {
    const result = await funnelSub('unenroll')(ctx());

    expect(result).toEqual({
      success: true,
      data: { previouslyEnrolled: false, previouslyConsented: false },
    });
    expect(printErrorSpy).not.toHaveBeenCalled();
    expect(printSuccessSpy).not.toHaveBeenCalled();
  });
});
