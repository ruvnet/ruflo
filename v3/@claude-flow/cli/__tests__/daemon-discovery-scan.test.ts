/**
 * Daemon discovery reads each process's command line. On Windows it used to
 * read the `tasklist /v` Window Title instead, which is "N/A" for a detached
 * daemon, so `daemon status --all`, `daemon stop --all`, the stale-daemon
 * reaper and the fleet warning never found a daemon there. Stopping one with
 * `taskkill` also needs /f: without it Windows refuses a windowless process.
 *
 * The process tests use only dummy node processes they start and stop
 * themselves; their argv looks like a daemon's. Other daemons that may be
 * running on the machine are never in scope: the reaper only targets the
 * dummy's temporary workspace, and `stop --all` gets an injected scan.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  daemonCommand,
  daemonCommandLineBelongsToWorkspace,
  extractWorkspaceFromDaemonLine,
  scanRunningDaemons,
  stopAllDaemons,
} from '../src/commands/daemon.js';
import { parsePsOutput, parseWin32ProcessJson } from '../src/services/process-list.js';
import type { CommandContext } from '../src/types.js';

const roots: string[] = [];
const children: ChildProcess[] = [];

/** A temporary workspace whose path contains a space, as on many Windows hosts. */
function workspace(): string {
  const ws = mkdtempSync(join(tmpdir(), 'ruflo scan '));
  mkdirSync(join(ws, '.claude-flow'), { recursive: true });
  roots.push(ws);
  return ws;
}

/** A dummy process whose command line looks like a daemon stamped for `ws`. */
function fakeDaemon(ws: string): number {
  const cli = join(ws, 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js');
  const child = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1e9)', '--', cli, 'daemon', 'start', '--foreground', '--quiet', '--workspace', ws],
    { stdio: 'ignore', windowsHide: true },
  );
  children.push(child);
  if (!child.pid) throw new Error('dummy did not start');
  return child.pid;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitDead(pid: number, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !alive(pid);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const c of children.splice(0)) {
    try { c.kill(); } catch { /* already gone */ }
  }
  for (const r of roots.splice(0)) {
    try { rmSync(r, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

describe('Windows command-line format', () => {
  const root = 'C:\\Users\\some user\\proj';
  const line = `"C:\\Program Files\\nodejs\\node.exe" C:\\x\\@claude-flow\\cli\\bin\\cli.js daemon start --foreground --quiet --workspace "${root}"`;

  it('matches a quoted --workspace path to its workspace only', () => {
    expect(daemonCommandLineBelongsToWorkspace(line, root)).toBe(true);
    expect(daemonCommandLineBelongsToWorkspace(line, 'C:\\Users\\some user\\pro')).toBe(false);
    expect(daemonCommandLineBelongsToWorkspace(line.replace(root, `${root}-b`), root)).toBe(false);
  });

  it('extracts a quoted --workspace path without its quotes', () => {
    expect(extractWorkspaceFromDaemonLine(line)).toBe(root);
    expect(extractWorkspaceFromDaemonLine('node cli.js daemon start --foreground --workspace C:\\a\\b')).toBe('C:\\a\\b');
  });

  it('parses Win32_Process JSON (array, single row, unreadable rows)', () => {
    expect(parseWin32ProcessJson('')).toEqual([]);
    expect(parseWin32ProcessJson('[]')).toEqual([]);
    expect(parseWin32ProcessJson('{"ProcessId":12,"CommandLine":"a b"}')).toEqual([{ pid: 12, commandLine: 'a b' }]);
    expect(parseWin32ProcessJson('[{"ProcessId":12,"CommandLine":"a"},{"ProcessId":13,"CommandLine":null},{"ProcessId":0,"CommandLine":"x"}]'))
      .toEqual([{ pid: 12, commandLine: 'a' }]);
  });

  it('parses ps output, keeping only matching lines', () => {
    const out = '  PID COMMAND\n  12 node cli.js daemon start --foreground --workspace /a b\n  13 vim notes\n';
    expect(parsePsOutput(out, 'daemon start --foreground'))
      .toEqual([{ pid: 12, commandLine: 'node cli.js daemon start --foreground --workspace /a b' }]);
  });
});

describe('daemon discovery on the real process table', () => {
  it('daemon status --all sees a running daemon and its workspace', async () => {
    const ws = workspace();
    const pid = fakeDaemon(ws);
    const found = await scanRunningDaemons();
    expect(found).toContainEqual({ pid, workspace: ws });
  }, 30_000);

  it('daemon stop reaps an untracked daemon of this workspace and leaves other workspaces alone', async () => {
    const ws = workspace();
    const mine = fakeDaemon(ws);
    const otherWs = `${ws}-other`;
    mkdirSync(otherWs, { recursive: true });
    roots.push(otherWs);
    const other = fakeDaemon(otherWs);

    const stop = daemonCommand.subcommands?.find((s) => s.name === 'stop')?.action;
    if (!stop) throw new Error('no daemon stop subcommand');
    vi.spyOn(process, 'cwd').mockReturnValue(ws);
    await stop({ args: [], flags: { quiet: true }, cwd: ws, interactive: false } as unknown as CommandContext);

    expect(await waitDead(mine)).toBe(true);
    expect(alive(other)).toBe(true);
  }, 30_000);

  it('daemon stop --all stops each daemon the scan reports and clears its PID file', async () => {
    const ws = workspace();
    const pid = fakeDaemon(ws);
    const pidFile = join(ws, '.claude-flow', 'daemon.pid');
    writeFileSync(pidFile, String(pid));
    const elsewhere = workspace(); // run from a workspace with no daemon of its own
    vi.spyOn(process, 'cwd').mockReturnValue(elsewhere);

    const result = await stopAllDaemons(true, async () => [{ pid, workspace: ws }]);

    expect(result.data).toEqual({ stopped: 1 });
    expect(await waitDead(pid)).toBe(true);
    expect(existsSync(pidFile)).toBe(false);
  }, 30_000);
});
