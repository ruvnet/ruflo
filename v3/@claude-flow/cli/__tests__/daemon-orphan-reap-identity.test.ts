/**
 * WorkerDaemon.start() reaps headless `claude --print` children that a
 * crashed daemon left behind, from the PIDs in .claude-flow/daemon-children.json.
 * It sent SIGTERM to every live PID in that file without checking what the
 * PID names now, so a reused PID, or a file shipped in a cloned repository,
 * got an unrelated process killed.
 *
 * Every process signalled here is one this test started.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkerDaemon } from '../src/services/worker-daemon.js';
import { isHeadlessWorkerCommandLine, isRufloCommandLine, readCommandLines } from '../src/services/process-command-line.js';

const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const c of children.splice(0)) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function idle(...extraArgs: string[]): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)', '--', ...extraArgs], { stdio: 'ignore', windowsHide: true });
  children.push(child);
  return child;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const settle = () => new Promise((r) => setTimeout(r, 300));

function reapWith(pids: number[], daemonPid = 999_999): string {
  const root = mkdtempSync(join(tmpdir(), 'daemon-reap-'));
  roots.push(root);
  mkdirSync(join(root, '.claude-flow'), { recursive: true });
  writeFileSync(join(root, '.claude-flow', 'daemon-children.json'), JSON.stringify({ pids, daemonPid }));
  (new WorkerDaemon(root) as unknown as { reapOrphanedChildren(): void }).reapOrphanedChildren();
  return root;
}

describe('reapOrphanedChildren', () => {
  it('leaves a live process that is not a headless worker alone', async () => {
    const victim = idle();
    await settle();
    const root = reapWith([victim.pid!]);
    await settle();
    expect(alive(victim.pid!)).toBe(true);
    expect(existsSync(join(root, '.claude-flow', 'daemon-children.json'))).toBe(false);
  }, 30_000);

  it('still reaps an orphaned `claude --print --output-format json` child', async () => {
    const orphan = idle('claude', '--print', '--output-format', 'json');
    await settle();
    reapWith([orphan.pid!]);
    await new Promise((r) => orphan.exitCode !== null || orphan.signalCode !== null ? r(null) : orphan.once('exit', r));
    expect(alive(orphan.pid!)).toBe(false);
  }, 30_000);

  it('leaves the children of a daemon that is still running alone', async () => {
    const daemon = idle('ruflo', 'daemon', 'start', '--foreground');
    const child = idle('claude', '--print', '--output-format', 'json');
    await settle();
    reapWith([child.pid!], daemon.pid!);
    await settle();
    expect(alive(child.pid!)).toBe(true);
  }, 30_000);
});

describe('process command lines', () => {
  it('reads the command line of a live process', async () => {
    const child = idle('claude', '--print', '--output-format', 'json');
    await settle();
    const lines = readCommandLines([child.pid!]);
    expect(lines.get(child.pid!)).toMatch(/claude --print --output-format json/);
  }, 30_000);

  it('reports nothing for a PID that is not running', () => {
    expect(readCommandLines([0x7ffffffe]).size).toBe(0);
  });

  it('recognises headless workers and ruflo processes', () => {
    expect(isHeadlessWorkerCommandLine('"C:\\\\x\\\\claude.exe" --print --output-format json --plugin-dir y')).toBe(true);
    expect(isHeadlessWorkerCommandLine('/usr/bin/claude')).toBe(false);
    expect(isHeadlessWorkerCommandLine('node -e x')).toBe(false);
    expect(isRufloCommandLine('node /usr/lib/node_modules/@claude-flow/cli/bin/cli.js daemon start --foreground')).toBe(true);
    expect(isRufloCommandLine('/usr/bin/ssh-agent')).toBe(false);
  });
});
