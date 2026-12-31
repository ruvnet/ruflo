/**
 * `appliance run` was wired against an API `RvfaRunner` never had: the
 * command called `new RvfaRunner({ file, mode, isolation })` and then
 * `runner.boot()` with no options, while the runner exposes a private
 * constructor, a `fromFile()` factory and `boot(options)`. Every run died
 * with `reader.getHeader is not a function` before the appliance was read.
 *
 * These tests run the real parser and subcommand action; only the runner
 * module is mocked, and the mock deliberately has the real shape (a private
 * constructor plus `fromFile`) so a regression to `new RvfaRunner(...)` fails.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fileURLToPath } from 'node:url';

interface BootOptions {
  mode: string;
  isolation: string;
  passphrase?: string;
}
interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  duration: number;
}

const bootCalls: Array<{ file: string; options: BootOptions }> = [];
let nextResult: RunResult = { exitCode: 0, stdout: 'appliance says hi\n', stderr: '', duration: 1 };

vi.mock('../src/appliance/rvfa-runner.js', () => ({
  RvfaRunner: class RvfaRunnerMock {
    constructor() {
      throw new Error('RvfaRunner must be created with fromFile()');
    }
    static async fromFile(file: string) {
      return {
        boot: async (options: BootOptions): Promise<RunResult> => {
          bootCalls.push({ file, options });
          return nextResult;
        },
      };
    }
  },
}));

import applianceCommand from '../src/commands/appliance.js';
import { CommandParser } from '../src/parser.js';
import type { CommandContext, CommandResult } from '../src/types.js';

const EXISTING = fileURLToPath(import.meta.url);

async function run(argv: string[]): Promise<CommandResult> {
  const parser = new CommandParser({ allowUnknownFlags: true });
  parser.registerCommand(applianceCommand);
  const { flags } = parser.parse(['appliance', ...argv]);
  const sub = applianceCommand.subcommands!.find((c) => c.name === argv[0])!;
  return (await sub.action!({ args: [], flags, cwd: process.cwd(), interactive: false } as unknown as CommandContext))!;
}

function captureOutput(): { text: string; restore: () => void } {
  let out = '';
  const spies = [process.stdout, process.stderr].map((stream) =>
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    }),
  );
  return {
    get text() { return out; },
    restore: () => { for (const spy of spies) spy.mockRestore(); },
  };
}

async function runQuietly(argv: string[]): Promise<{ result: CommandResult; text: string }> {
  const cap = captureOutput();
  let result: CommandResult;
  try {
    result = await run(argv);
  } finally {
    cap.restore();
  }
  return { result: result!, text: cap.text };
}

describe('appliance run wiring', () => {
  beforeEach(() => {
    bootCalls.length = 0;
    nextResult = { exitCode: 0, stdout: 'appliance says hi\n', stderr: '', duration: 1 };
    delete process.env.RVFA_VAULT_PASSPHRASE;
  });

  afterEach(() => {
    delete process.env.RVFA_VAULT_PASSPHRASE;
  });

  it('uses RvfaRunner.fromFile and forwards mode/isolation to boot', async () => {
    const { result, text } = await runQuietly([
      'run', '--file', EXISTING, '--mode', 'mcp', '--isolation', 'container',
    ]);

    expect(result).toMatchObject({ success: true });
    expect(bootCalls).toHaveLength(1);
    expect(bootCalls[0].file).toBe(EXISTING);
    expect(bootCalls[0].options).toMatchObject({ mode: 'mcp', isolation: 'container' });
    expect(text).toContain('appliance says hi');
  });

  it('forwards --passphrase and falls back to RVFA_VAULT_PASSPHRASE', async () => {
    await runQuietly(['run', '-f', EXISTING, '--passphrase', 'sekret']);
    expect(bootCalls[0].options.passphrase).toBe('sekret');

    bootCalls.length = 0;
    process.env.RVFA_VAULT_PASSPHRASE = 'from-env';
    await runQuietly(['run', '-f', EXISTING]);
    expect(bootCalls[0].options.passphrase).toBe('from-env');
  });

  it('returns a failure when the runner exits non-zero', async () => {
    nextResult = {
      exitCode: 2,
      stdout: 'partial output',
      stderr: 'API-key vault could not be decrypted',
      duration: 1,
    };

    const { result, text } = await runQuietly(['run', '-f', EXISTING]);

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(text).toContain('API-key vault could not be decrypted');
  });
});
