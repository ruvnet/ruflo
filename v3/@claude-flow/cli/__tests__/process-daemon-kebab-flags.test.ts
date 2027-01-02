/**
 * `process daemon` read `ctx.flags['pid-file']` and `ctx.flags['log-file']`,
 * but the parser stores long flags under their camelCase keys (`pidFile`,
 * `logFile`). `--pid-file` and `--log-file` were ignored, so the daemon
 * always wrote, read and removed `.claude-flow/daemon.pid` in the current
 * directory.
 *
 * Runs the real parser and the real `daemon` subcommand action.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { processCommand } from '../src/commands/process.js';
import { CommandParser } from '../src/parser.js';
import type { CommandContext, CommandResult } from '../src/types.js';

let dir: string;
let cwd: string;
let logged: string;

async function run(argv: string[]): Promise<CommandResult> {
  const parser = new CommandParser({ allowUnknownFlags: true });
  parser.registerCommand(processCommand);
  const { flags } = parser.parse(['process', 'daemon', ...argv]);
  const daemon = processCommand.subcommands!.find((c) => c.name === 'daemon')!;
  return (await daemon.action!({ args: [], flags, cwd: dir, interactive: false } as unknown as CommandContext))!;
}

describe('process daemon reads --pid-file and --log-file', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ruflo-process-daemon-'));
    cwd = process.cwd();
    process.chdir(dir);
    logged = '';
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged += args.join(' ') + '\n'; });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes the PID file named by --pid-file and reports --log-file', async () => {
    const pidFile = join(dir, 'custom', 'my.pid');
    const logFile = join(dir, 'custom', 'my.log');

    const result = await run(['--action', 'start', '--pid-file', pidFile, '--log-file', logFile, '--port', '4100']);

    expect(result.success).toBe(true);
    expect(existsSync(pidFile)).toBe(true);
    expect(JSON.parse(readFileSync(pidFile, 'utf-8')).port).toBe(4100);
    expect(existsSync(join(dir, '.claude-flow', 'daemon.pid'))).toBe(false);
    expect(logged).toContain(`Log file: ${logFile}`);
  });

  it('stops the daemon recorded in the --pid-file', async () => {
    const pidFile = join(dir, 'other.pid');
    await run(['--action', 'start', '--pid-file', pidFile]);
    expect(existsSync(pidFile)).toBe(true);

    await run(['--action', 'stop', '--pid-file', pidFile]);

    expect(existsSync(pidFile)).toBe(false);
    expect(logged).toContain('Daemon stopped successfully');
  });

  it('still uses .claude-flow/daemon.pid when no --pid-file is given', async () => {
    await run(['--action', 'start']);

    expect(existsSync(join(dir, '.claude-flow', 'daemon.pid'))).toBe(true);
  });
});
