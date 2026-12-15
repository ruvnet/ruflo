/**
 * `start` and `swarm` commands reported actions that never happened:
 *
 * - `start` said "MCP server started on port 3000"; mcp_start only reports
 *   the in-process tools and no server listens anywhere.
 * - `start --daemon` wrote its own PID over the worker daemon's daemon.pid and
 *   exited, and `start stop` deleted daemon.pid without stopping anything, so
 *   a running worker daemon became invisible to `daemon status` / `daemon stop`.
 * - `start stop` said "MCP server stopped" although mcp_stop stopped nothing.
 * - `swarm start` recorded a made-up id instead of the one swarm_init created,
 *   so `swarm stop` printed "MCP swarm stopped" while that swarm kept running.
 * - `swarm scale` printed "Spawning N new agents... Swarm scaled" and did nothing.
 *
 * The commands run against the real in-process MCP tools in a temp project.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Command, CommandContext, CommandResult } from '../src/types.js';
import { startCommand } from '../src/commands/start.js';
import { swarmCommand } from '../src/commands/swarm.js';

vi.mock('../src/ruvector/graph-backend.js', () => ({ addNode: vi.fn() }));

let dir: string;
let prevCwd: string;
let prevEnv: string | undefined;
let printed: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'start-swarm-truthful-'));
  mkdirSync(join(dir, '.claude-flow'));
  writeFileSync(join(dir, '.claude-flow', 'config.yaml'), 'mcp:\n  autoStart: true\n');
  prevCwd = process.cwd();
  prevEnv = process.env.CLAUDE_FLOW_CWD;
  process.chdir(dir);
  process.env.CLAUDE_FLOW_CWD = dir;
  printed = [];
  const capture = (chunk: unknown) => { printed.push(String(chunk)); return true; };
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as typeof process.stdout.write);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as typeof process.stderr.write);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(prevCwd);
  if (prevEnv === undefined) delete process.env.CLAUDE_FLOW_CWD;
  else process.env.CLAUDE_FLOW_CWD = prevEnv;
  rmSync(dir, { recursive: true, force: true });
});

const text = () => printed.join('');
const sub = (cmd: Command, name: string) => {
  const c = cmd.subcommands?.find(s => s.name === name);
  if (!c?.action) throw new Error(`no subcommand ${name}`);
  return c;
};
const run = async (cmd: Command, flags: Record<string, unknown> = {}, args: string[] = []) =>
  (await cmd.action!({ args, flags: { _: [], ...flags }, cwd: dir, interactive: false } as CommandContext)) as CommandResult;
const swarmStore = () =>
  JSON.parse(readFileSync(join(dir, '.claude-flow', 'swarm', 'swarm-state.json'), 'utf-8')).swarms as
    Record<string, { status: string; agents: string[]; maxAgents: number }>;
const agentStore = () =>
  JSON.parse(readFileSync(join(dir, '.claude-flow', 'agents', 'store.json'), 'utf-8')).agents as
    Record<string, { status: string; agentType: string }>;
const liveMembers = (swarmId: string) =>
  swarmStore()[swarmId].agents.filter(id => agentStore()[id] && agentStore()[id].status !== 'terminated');
const pidFile = () => join(dir, '.claude-flow', 'daemon.pid');

describe('start', () => {
  it('does not claim an MCP server was started on a port', async () => {
    const r = await run(startCommand);
    expect(r.success).toBe(true);
    expect(text()).not.toMatch(/MCP server started/i);
    expect(text()).not.toMatch(/localhost:3000/);
    expect((r.data as any).mcp.serverStarted).toBe(false);
  });

  it('--daemon leaves the worker daemon PID file alone', async () => {
    writeFileSync(pidFile(), '424242');
    const r = await run(startCommand, { daemon: true });
    expect(r.success).toBe(true);
    expect(readFileSync(pidFile(), 'utf-8')).toBe('424242');
    expect(text()).not.toMatch(/Running in daemon mode/);
  });

  it('`start stop` leaves the worker daemon PID file alone and does not claim to stop an MCP server', async () => {
    await run(startCommand);
    writeFileSync(pidFile(), '424242');
    printed.length = 0;
    const r = await run(sub(startCommand, 'stop'), { force: true });
    expect(r.success).toBe(true);
    expect(existsSync(pidFile())).toBe(true);
    expect(text()).not.toMatch(/MCP server stopped/);
  });

  it('points at a command that exists', async () => {
    await run(startCommand);
    expect(text()).not.toMatch(/claude-flow stop\b/);
  });
});

describe('swarm start / stop', () => {
  it('records the swarm id that swarm_init created, and `swarm stop` terminates that swarm', async () => {
    const r = await run(sub(swarmCommand, 'start'), { objective: 'Build API', strategy: 'development' });
    expect(r.success).toBe(true);
    const id = (r.data as any).swarmId as string;
    const local = JSON.parse(readFileSync(join(dir, '.swarm', 'state.json'), 'utf-8'));
    expect(local.swarmId).toBe(id);
    expect(swarmStore()[id]?.status).toBe('running');

    const s = await run(sub(swarmCommand, 'stop'), { force: true });
    expect(s.success).toBe(true);
    expect(swarmStore()[id].status).toBe('terminated');
  });

  it('`swarm stop` does not claim an MCP swarm stopped when the MCP store has no such swarm', async () => {
    const s = await run(sub(swarmCommand, 'stop'), { force: true }, ['swarm-missing']);
    expect(text()).not.toMatch(/MCP swarm stopped/);
    expect(s.success).toBe(true);
  });
});

describe('swarm scale', () => {
  const initSwarm = async (maxAgents = 8) => {
    const r = await run(sub(swarmCommand, 'init'), { topology: 'hierarchical', 'max-agents': maxAgents, maxAgents });
    expect(r.success).toBe(true);
    return Object.keys(swarmStore())[0];
  };

  it('spawns agents into the swarm and scales back down', async () => {
    const id = await initSwarm();
    const up = await run(sub(swarmCommand, 'scale'), { agents: 3 }, [id]);
    expect(up.success).toBe(true);
    expect(liveMembers(id)).toHaveLength(3);

    printed.length = 0;
    const again = await run(sub(swarmCommand, 'scale'), { agents: 3 }, [id]);
    expect(again.success).toBe(true);
    expect(liveMembers(id)).toHaveLength(3);
    expect(text()).toMatch(/already at target/i);

    const down = await run(sub(swarmCommand, 'scale'), { agents: 1 }, [id]);
    expect(down.success).toBe(true);
    expect(liveMembers(id)).toHaveLength(1);
  });

  it('reports failure instead of success when the swarm cannot hold the target', async () => {
    const id = await initSwarm(2);
    const r = await run(sub(swarmCommand, 'scale'), { agents: 5 }, [id]);
    expect(r.success).toBe(false);
    expect(liveMembers(id)).toHaveLength(2);
    expect(text()).not.toMatch(/scaled to 5/);
  });

  it('fails for a swarm that does not exist', async () => {
    const r = await run(sub(swarmCommand, 'scale'), { agents: 2 }, ['swarm-missing']);
    expect(r.success).toBe(false);
  });
});
