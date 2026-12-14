import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { funnelCommand } from '../src/commands/funnel.js';
import { settingsCommand } from '../src/commands/settings.js';
import { output } from '../src/output.js';
import { getDisclosure } from '../src/funnel/disclosure.js';
import { hasConsent, recordConsent } from '../src/funnel/consent.js';
import { getEnrollment } from '../src/funnel/payout.js';
import type { Command, CommandContext } from '../src/types.js';

const sub = (command: Command, ...names: string[]) => {
  let current = command;
  for (const name of names) {
    const found = current.subcommands?.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`missing subcommand ${names.join(' ')}`);
    current = found;
  }
  if (!current.action) throw new Error(`missing action ${names.join(' ')}`);
  return current.action;
};

const ctx = (): CommandContext =>
  ({ args: [], flags: { quiet: true }, cwd: process.cwd(), interactive: false }) as CommandContext;

const cannotExercisePermissions = process.platform === 'win32' || process.getuid?.() === 0;

let stateDir: string;
let savedEnv: NodeJS.ProcessEnv;
let printErrorSpy: ReturnType<typeof vi.spyOn>;
let printSuccessSpy: ReturnType<typeof vi.spyOn>;

function seedNoticesState(): void {
  fs.writeFileSync(path.join(stateDir, 'funnel.json'), JSON.stringify({ enabled: true }));
  fs.writeFileSync(path.join(stateDir, 'funnel-disclosure.json'), JSON.stringify({
    state: 'disclosed_enabled',
    firstShownAt: '2026-01-01T00:00:00.000Z',
  }));
  fs.writeFileSync(path.join(stateDir, 'funnel-id.json'), JSON.stringify({ id: 'test-id' }));
  fs.writeFileSync(path.join(stateDir, 'funnel-events.jsonl'), '{"event":"session_active"}\n');
}

function seedEnrollment(): void {
  recordConsent('rev-share-payout', true, 'test');
  fs.writeFileSync(path.join(stateDir, 'funnel-payout.json'), JSON.stringify({
    enrollment_token: 'test-token',
    kyc_status: 'verified',
    enrolled_at: '2026-01-01T00:00:00.000Z',
    payout_account_last4: '1234',
    policy_version: 1,
  }));
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-notices-off-io-'));
  savedEnv = { ...process.env };
  process.env.RUFLO_STATE_DIR = stateDir;
  for (const key of ['RUFLO_FUNNEL', 'RUFLO_ENTERPRISE_POLICY', 'CI', 'GITHUB_ACTIONS']) {
    delete process.env[key];
  }
  printErrorSpy = vi.spyOn(output, 'printError').mockImplementation(() => undefined);
  printSuccessSpy = vi.spyOn(output, 'printSuccess').mockImplementation(() => undefined);
});

afterEach(() => {
  printErrorSpy.mockRestore();
  printSuccessSpy.mockRestore();
  process.env = savedEnv;
  try { fs.chmodSync(stateDir, 0o700); } catch { /* already removed */ }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('settings notices off state I/O failures (#5390)', () => {
  it.skipIf(cannotExercisePermissions)(
    'reports partial failure when the state directory is read-only',
    async () => {
      seedNoticesState();
      fs.chmodSync(stateDir, 0o500);

      const result = await sub(settingsCommand, 'notices', 'off')(ctx());
      const unfinished = [
        'could not save the disabled setting',
        'could not record the disclosure decline',
        'could not delete funnel-id.json',
        'could not delete funnel-events.jsonl',
      ];

      expect(result).toEqual({
        success: false,
        exitCode: 1,
        data: { partial: true, unfinished },
      });
      expect(printErrorSpy).toHaveBeenCalledTimes(1);
      const error = String(printErrorSpy.mock.calls[0][0]);
      expect(error).toMatch(/^Notices opt-out incomplete:/);
      expect(error).not.toContain('Funnel');
      for (const item of unfinished) expect(error).toContain(item);
      expect(error).toContain(stateDir);
      expect(printSuccessSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(stateDir, 'funnel-id.json'))).toBe(true);
      expect(fs.existsSync(path.join(stateDir, 'funnel-events.jsonl'))).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(stateDir, 'funnel.json'), 'utf-8')).enabled).toBe(true);
      expect(getDisclosure().state).toBe('disclosed_enabled');
    },
  );

  it('succeeds when state is writable and preserves the success message', async () => {
    seedNoticesState();
    recordConsent('telemetry', true, 'test');

    const result = await sub(settingsCommand, 'notices', 'off')(ctx());

    expect(result).toEqual({ success: true });
    expect(printErrorSpy).not.toHaveBeenCalled();
    expect(printSuccessSpy).toHaveBeenCalledWith('Notices disabled. Local notice data deleted.');
    expect(fs.existsSync(path.join(stateDir, 'funnel-id.json'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'funnel-events.jsonl'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, 'funnel.json'), 'utf-8')).enabled).toBe(false);
    expect(getDisclosure().state).toBe('disclosed_disabled');
    expect(hasConsent('telemetry')).toBe(true);
  });

  it('succeeds when funnel data files are already absent', async () => {
    const result = await sub(settingsCommand, 'notices', 'off')(ctx());

    expect(result).toEqual({ success: true });
    expect(printErrorSpy).not.toHaveBeenCalled();
    expect(printSuccessSpy).toHaveBeenCalledWith('Notices disabled. Local notice data deleted.');
    expect(getDisclosure().state).toBe('disclosed_disabled');
  });
});

describe('funnel unenroll state I/O failures (#5390)', () => {
  it.skipIf(cannotExercisePermissions)(
    'reports partial failure when the state directory is read-only',
    async () => {
      seedEnrollment();
      fs.chmodSync(stateDir, 0o500);

      const result = await sub(funnelCommand, 'unenroll')(ctx());
      const unfinished = [
        'could not record the rev-share consent decline; rev-share consent is still granted',
        'could not delete funnel-payout.json',
      ];

      expect(result).toEqual({
        success: false,
        exitCode: 1,
        data: {
          previouslyEnrolled: true,
          previouslyConsented: true,
          partial: true,
          unfinished,
        },
      });
      expect(printErrorSpy).toHaveBeenCalledTimes(1);
      const error = String(printErrorSpy.mock.calls[0][0]);
      for (const item of unfinished) expect(error).toContain(item);
      expect(error).toContain(stateDir);
      expect(printSuccessSpy).not.toHaveBeenCalled();
      expect(hasConsent('rev-share-payout')).toBe(true);
      expect(fs.existsSync(path.join(stateDir, 'funnel-payout.json'))).toBe(true);
    },
  );

  it('succeeds when state is writable and preserves the success message', async () => {
    seedEnrollment();

    const result = await sub(funnelCommand, 'unenroll')(ctx());

    expect(result).toEqual({
      success: true,
      data: { previouslyEnrolled: true, previouslyConsented: true },
    });
    expect(printErrorSpy).not.toHaveBeenCalled();
    expect(printSuccessSpy).toHaveBeenCalledWith(
      'Unenrolled locally. Funnel messages still render; your install just no longer earns.',
    );
    expect(hasConsent('rev-share-payout')).toBe(false);
    expect(getEnrollment()).toBeNull();
  });

  it('keeps the nothing-to-unenroll path successful', async () => {
    const result = await sub(funnelCommand, 'unenroll')(ctx());

    expect(result).toEqual({
      success: true,
      data: { previouslyEnrolled: false, previouslyConsented: false },
    });
    expect(printErrorSpy).not.toHaveBeenCalled();
    expect(printSuccessSpy).not.toHaveBeenCalled();
  });
});
