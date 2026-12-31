import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doctorCommand } from '../src/commands/doctor.js';
import { CommandParser } from '../src/parser.js';
import { output } from '../src/output.js';

/** Regression for ruflo#5507 — duplicate arrow wrappers broke stable JSON IDs. */
describe('doctor stable JSON IDs (#5507)', () => {
  let stdout: string;

  beforeEach(() => {
    stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(output, 'createSpinner');
    vi.stubEnv('CLAUDE_FLOW_ENCRYPT_AT_REST', '0');
    vi.stubEnv('CLAUDE_FLOW_ENCRYPTION_KEY', '');
    vi.stubEnv('RUFLO_DAEMON_AUTOSTART', '0');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function run(args: string[]) {
    stdout = '';
    const parser = new CommandParser();
    parser.registerCommand(doctorCommand);
    const parsed = parser.parse(['doctor', ...args]);
    expect(parser.validateFlags(parsed.flags, doctorCommand)).toEqual([]);
    const result = await doctorCommand.action!({
      flags: parsed.flags,
      args: parsed.positional,
      cwd: process.cwd(),
      interactive: false,
    });
    const document = stdout.trim() ? JSON.parse(stdout) : null;
    return { result, document };
  }

  it('runs auto-approve under --json with a stable id', async () => {
    const { result, document } = await run(['--json', '-c', 'auto-approve']);
    expect(result).toMatchObject({ success: true, exitCode: 0 });
    expect(document).toMatchObject({ schemaVersion: 1, checks: [{ id: 'auto-approve' }] });
    expect(document.error).toBeUndefined();
  });

  it('does not abort the default --json suite with a missing stable ID', async () => {
    const { document } = await run(['--json']);
    expect(document?.error).not.toBe('Doctor check is missing a stable JSON ID');
    expect(document?.checks?.length).toBeGreaterThan(0);
    expect(document.checks.every((check: { id: string }) => typeof check.id === 'string' && check.id.length > 0)).toBe(true);
  });

  it('assigns a stable id for every single-component doctor check', async () => {
    const singles = [
      'version', 'node', 'npm', 'claude', 'browser', 'config', 'stale-settings',
      'auto-approve', 'helpers', 'daemon', 'memory-package', 'native-addon',
      'learning', 'api', 'git', 'mcp', 'mcp-overhead', 'aidefence', 'disk',
      'typescript', 'agentic-flow', 'encryption', 'federation', 'metaharness',
      'metaharness-integration', 'funnel', 'auth', 'typesafe', 'mods',
      'learning-loop', 'compact-snapshots', 'headless-plugins', 'provenance',
    ];
    for (const component of singles) {
      const { document } = await run(['--json', '-c', component]);
      expect(document?.error, component).not.toBe('Doctor check is missing a stable JSON ID');
      expect(document?.checks?.length, component).toBeGreaterThan(0);
      for (const check of document.checks) {
        expect(typeof check.id, `${component} check id`).toBe('string');
        expect(check.id.length, `${component} check id`).toBeGreaterThan(0);
      }
    }
  });
});