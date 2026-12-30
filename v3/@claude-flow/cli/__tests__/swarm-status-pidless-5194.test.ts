/**
 * #5194: `swarm_status` must not terminate an intentionally PID-less swarm
 * just because its `updatedAt` is old. Default `swarm_init` omits `pid` unless
 * `config.trackHostProcess === true`; a status read writes no heartbeat, so
 * age is not evidence that the native executors have ended. Only an explicit
 * `swarm_shutdown` or a tracked dead PID may terminate a running swarm.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/mcp-tools/types.js', () => ({
  getProjectCwd: () => process.env.CLAUDE_FLOW_CWD || process.cwd(),
}));

import { loadSwarmStore, swarmTools } from '../src/mcp-tools/swarm-tools.js';

const STATE_FILE = '.claude-flow/swarm/swarm-state.json';
const HOURS_25_AGO = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

let root: string;

function seed(swarm: Record<string, unknown>): string {
  const dir = join(root, '.claude-flow', 'swarm');
  mkdirSync(dir, { recursive: true });
  const file = join(root, STATE_FILE);
  writeFileSync(file, JSON.stringify({
    version: '3.0.0',
    swarms: { 'swarm-under-test': swarm },
  }, null, 2));
  return file;
}

function pidlessSwarm(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    swarmId: 'swarm-under-test',
    topology: 'mesh',
    maxAgents: 2,
    status: 'running',
    agents: ['agent-1'],
    tasks: ['task-1'],
    config: { topology: 'mesh', maxAgents: 2 },
    createdAt: HOURS_25_AGO,
    updatedAt: HOURS_25_AGO,
    ...overrides,
  };
}

const swarmStatus = swarmTools.find(tool => tool.name === 'swarm_status')!;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ruflo-5194-'));
  process.env.CLAUDE_FLOW_CWD = root;
});

afterEach(() => {
  delete process.env.CLAUDE_FLOW_CWD;
  rmSync(root, { recursive: true, force: true });
});

describe('swarm_status orphan reconciliation (#5194)', () => {
  it('keeps a pid-less running swarm running when updatedAt is 25h old', async () => {
    seed(pidlessSwarm());

    const result = await swarmStatus.handler({ swarmId: 'swarm-under-test' }) as Record<string, unknown>;

    expect(result.status).toBe('running');
    expect(result.success).not.toBe(false);
  });

  it('does not rewrite the ledger on a status read of a stale pid-less swarm', async () => {
    const file = seed(pidlessSwarm());
    const before = readFileSync(file, 'utf8');

    await swarmStatus.handler({ swarmId: 'swarm-under-test' });

    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('loadSwarmStore leaves the record, its terminationReason and updatedAt untouched', () => {
    seed(pidlessSwarm());

    const record = loadSwarmStore().swarms['swarm-under-test'];

    expect(record.status).toBe('running');
    expect(record.terminationReason).toBeUndefined();
    expect(record.updatedAt).toBe(HOURS_25_AGO);
    expect(record.agents).toEqual(['agent-1']);
    expect(record.tasks).toEqual(['task-1']);
    expect(record.config).toEqual({ topology: 'mesh', maxAgents: 2 });
  });

  it('still terminates a swarm whose tracked PID has exited (#1799 preserved)', async () => {
    const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
    expect(typeof dead.pid).toBe('number');
    seed(pidlessSwarm({ pid: dead.pid }));

    const record = loadSwarmStore().swarms['swarm-under-test'];

    expect(record.status).toBe('terminated');
    expect(record.terminationReason).toBe(`host process ${dead.pid} exited`);
  });

  it('keeps a swarm with a live tracked PID running', () => {
    seed(pidlessSwarm({ pid: process.pid }));

    expect(loadSwarmStore().swarms['swarm-under-test'].status).toBe('running');
  });

  it('does not resurrect or re-terminate an already explicit termination', () => {
    seed(pidlessSwarm({ status: 'terminated', terminationReason: 'explicit swarm_shutdown' }));

    const record = loadSwarmStore().swarms['swarm-under-test'];

    expect(record.status).toBe('terminated');
    expect(record.terminationReason).toBe('explicit swarm_shutdown');
  });
});
