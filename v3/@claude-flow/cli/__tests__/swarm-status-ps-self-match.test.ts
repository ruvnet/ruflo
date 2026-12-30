/**
 * getSwarmStatus() counts agentic-flow processes with `ps aux | grep -c`.
 * On POSIX the command's own `sh -c` and `grep` lines contain the pattern,
 * so with no agentic-flow process running it used to report one active
 * agent and an active swarm.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { getSwarmStatus } from '../src/funnel/local-signals.js';

const PATTERN = ['agentic', 'flow'].join('-');
const children: ChildProcess[] = [];

/** Matching processes, counted without a shell or grep. */
function realCount(): number {
  return execFileSync('ps', ['aux'], { encoding: 'utf-8' })
    .split('\n')
    .filter((line) => line.includes(PATTERN)).length;
}

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

describe.skipIf(process.platform === 'win32')('getSwarmStatus process count', () => {
  it('does not count its own ps/grep pipeline', () => {
    const expected = realCount();
    const status = getSwarmStatus();
    expect(status.activeAgents).toBe(expected);
    expect(status.coordinationActive).toBe(expected > 0);
  });

  it('counts each running agentic-flow process once', async () => {
    for (let i = 0; i < 2; i++) {
      children.push(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', `${PATTERN}-test-${i}`], { stdio: 'ignore' }));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const expected = realCount();
    expect(expected).toBeGreaterThanOrEqual(2);
    const status = getSwarmStatus();
    expect(status.activeAgents).toBe(expected);
    expect(status.coordinationActive).toBe(true);
  });
});
