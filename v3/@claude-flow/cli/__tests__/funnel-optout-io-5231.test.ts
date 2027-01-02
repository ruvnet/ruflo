import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { funnelCommand } from '../src/commands/funnel.js';
import { output } from '../src/output.js';
import { hasConsent, recordConsent } from '../src/funnel/consent.js';
import { getFunnelId } from '../src/funnel/events.js';
import { deleteStateFile } from '../src/funnel/state.js';
import type { CommandContext } from '../src/types.js';

const sub = (name: string) => {
  const found = funnelCommand.subcommands?.find((command) => command.name === name);
  if (!found?.action) throw new Error(`missing subcommand ${name}`);
  return found.action;
};

const ctx = (args: string[] = []): CommandContext =>
  ({ args, flags: { quiet: true }, cwd: process.cwd(), interactive: false }) as CommandContext;

const cannotExercisePermissions = process.platform === 'win32' || process.getuid?.() === 0;

let stateDir: string;
let savedEnv: NodeJS.ProcessEnv;
let printErrorSpy: ReturnType<typeof vi.spyOn>;
let printSuccessSpy: ReturnType<typeof vi.spyOn>;

function seedTelemetryData(): { id: string; queue: string } {
  recordConsent('telemetry', true, 'test');
  const id = getFunnelId();
  if (!id) throw new Error('failed to seed funnel id');
  const queue = `${JSON.stringify({ event: 'session_active', timestampBucket: '2026-12-02' })}\n`;
  fs.writeFileSync(path.join(stateDir, 'funnel-events.jsonl'), queue);
  return { id: fs.readFileSync(path.join(stateDir, 'funnel-id.json'), 'utf-8'), queue };
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'funnel-optout-5231-'));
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

describe('funnel opt-out state I/O failures (#5231)', () => {
  it.skipIf(cannotExercisePermissions)(
    'disable reports partial failure when the state directory is read-only',
    async () => {
      const seeded = seedTelemetryData();
      fs.chmodSync(stateDir, 0o500);

      const result = await sub('disable')(ctx());

      expect(result).toEqual({
        success: false,
        exitCode: 1,
        data: {
          partial: true,
          unfinished: [
            'could not save the disabled setting',
            'could not record the disclosure decline',
            'could not record the telemetry decline; telemetry consent is still granted',
            'could not delete funnel-id.json',
            'could not delete funnel-events.jsonl',
          ],
        },
      });
      expect(printErrorSpy).toHaveBeenCalledTimes(1);
      const error = String(printErrorSpy.mock.calls[0][0]);
      expect(error).toContain('could not save the disabled setting');
      expect(error).toContain('could not record the disclosure decline');
      expect(error).toContain('could not record the telemetry decline');
      expect(error).toContain('could not delete funnel-id.json');
      expect(error).toContain('could not delete funnel-events.jsonl');
      expect(error).toContain(stateDir);
      expect(printSuccessSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(stateDir, 'funnel-id.json'), 'utf-8')).toBe(seeded.id);
      expect(fs.readFileSync(path.join(stateDir, 'funnel-events.jsonl'), 'utf-8')).toBe(seeded.queue);
      expect(hasConsent('telemetry')).toBe(true);
    },
  );

  it.skipIf(cannotExercisePermissions)(
    'telemetry off reports partial failure when the state directory is read-only',
    async () => {
      const seeded = seedTelemetryData();
      fs.chmodSync(stateDir, 0o500);

      const result = await sub('telemetry')(ctx(['off']));

      expect(result).toEqual({
        success: false,
        exitCode: 1,
        data: {
          telemetry: true,
          partial: true,
          unfinished: [
            'could not record the telemetry decline; telemetry consent is still granted',
            'could not delete funnel-id.json',
            'could not delete funnel-events.jsonl',
          ],
        },
      });
      expect(printErrorSpy).toHaveBeenCalledTimes(1);
      const error = String(printErrorSpy.mock.calls[0][0]);
      expect(error).toContain('could not record the telemetry decline');
      expect(error).toContain('could not delete funnel-id.json');
      expect(error).toContain('could not delete funnel-events.jsonl');
      expect(error).toContain(stateDir);
      expect(printSuccessSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(stateDir, 'funnel-id.json'), 'utf-8')).toBe(seeded.id);
      expect(fs.readFileSync(path.join(stateDir, 'funnel-events.jsonl'), 'utf-8')).toBe(seeded.queue);
      expect(hasConsent('telemetry')).toBe(true);
    },
  );

  it('disable succeeds when state is writable and preserves the success message', async () => {
    seedTelemetryData();

    const result = await sub('disable')(ctx());

    expect(result).toEqual({ success: true });
    expect(printErrorSpy).not.toHaveBeenCalled();
    expect(printSuccessSpy).toHaveBeenCalledTimes(1);
    expect(printSuccessSpy).toHaveBeenCalledWith(
      'Funnel disabled. All promotional surfaces are off, no funnel.ruv.io requests are made, and local funnel data is deleted.',
    );
    expect(hasConsent('telemetry')).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'funnel-id.json'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'funnel-events.jsonl'))).toBe(false);
  });

  it('telemetry off succeeds when the ID and queue are already absent', async () => {
    recordConsent('telemetry', true, 'test');

    const result = await sub('telemetry')(ctx(['off']));

    expect(result).toEqual({ success: true, data: { telemetry: false } });
    expect(printErrorSpy).not.toHaveBeenCalled();
    expect(printSuccessSpy).toHaveBeenCalledTimes(1);
    expect(printSuccessSpy).toHaveBeenCalledWith(
      'Telemetry off. The pseudonymous ID and the local event queue are deleted.',
    );
    expect(hasConsent('telemetry')).toBe(false);
  });

  it.skipIf(cannotExercisePermissions)(
    'telemetry off succeeds in a read-only state directory when consent and data are absent',
    async () => {
      fs.chmodSync(stateDir, 0o500);

      const result = await sub('telemetry')(ctx(['off']));

      expect(result).toEqual({ success: true, data: { telemetry: false } });
      expect(printErrorSpy).not.toHaveBeenCalled();
      expect(printSuccessSpy).toHaveBeenCalledTimes(1);
      expect(hasConsent('telemetry')).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'consent.json'))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'funnel-id.json'))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'funnel-events.jsonl'))).toBe(false);
    },
  );

  it('deleteStateFile treats ENOENT and ENOTDIR as success', () => {
    expect(deleteStateFile('missing.json')).toBe(true);
    fs.writeFileSync(path.join(stateDir, 'not-a-directory'), '{}');
    expect(deleteStateFile('not-a-directory/child.json')).toBe(true);
  });

  it.skipIf(cannotExercisePermissions)(
    'deleteStateFile reports a permission failure',
    () => {
      fs.writeFileSync(path.join(stateDir, 'blocked.json'), '{}');
      fs.chmodSync(stateDir, 0o500);
      expect(deleteStateFile('blocked.json')).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'blocked.json'))).toBe(true);
    },
  );
});
