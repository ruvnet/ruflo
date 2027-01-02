/**
 * `swarm scale --agents N` counted the agents, printed "Spawning 3 new agents..."
 * and "Swarm scaled to N agents", and returned. It never started or stopped one.
 *
 * Runs the real parser, command actions and agent/swarm tools in a temp project.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { swarmCommand } from '../src/commands/swarm.js';
import { callMCPTool } from '../src/mcp-client.js';
import { agentTools } from '../src/mcp-tools/agent-tools.js';
import { CommandParser } from '../src/parser.js';
import type { CommandContext, CommandResult } from '../src/types.js';

type Agent = { agentId: string; agentType: string; status: string };

let dir: string;
let cwd: string;
let printed: string;

async function swarm(...argv: string[]): Promise<CommandResult> {
  const parser = new CommandParser({ allowUnknownFlags: true });
  parser.registerCommand(swarmCommand);
  const { command, flags, positional } = parser.parse(['swarm', ...argv]);
  const sub = swarmCommand.subcommands!.find((c) => c.name === command[1])!;
  return (await sub.action!({ args: positional, flags, cwd: dir, interactive: false } as unknown as CommandContext))!;
}

const json = (...path: string[]) => JSON.parse(readFileSync(join(dir, ...path), 'utf-8'));
const agentStore = () => join(dir, '.claude-flow', 'agents', 'store.json');

/** Live agents the project holds, in the order they were added. */
function live(): Agent[] {
  return (Object.values(json('.claude-flow', 'agents', 'store.json').agents) as Agent[])
    .filter((a) => a.status !== 'terminated');
}

async function spawn(agentId: string, agentType = 'coder', swarmId?: string): Promise<void> {
  const result = await callMCPTool<{ success: boolean }>('agent_spawn', { agentId, agentType, swarmId });
  expect(result.success).toBe(true);
}

function edit(agentId: string, change: Record<string, unknown>): void {
  const store = JSON.parse(readFileSync(agentStore(), 'utf-8'));
  Object.assign(store.agents[agentId], change);
  writeFileSync(agentStore(), JSON.stringify(store));
}

const activityCount = () => json('.claude-flow', 'metrics', 'swarm-activity.json').swarm.agent_count;

describe('swarm scale', () => {
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-swarm-scale-')));
    cwd = process.cwd();
    process.chdir(dir);
    vi.stubEnv('CLAUDE_FLOW_CWD', dir);
    printed = '';
    const capture = (chunk: unknown) => { printed += String(chunk); return true; };
    vi.spyOn(process.stdout, 'write').mockImplementation(capture as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture as typeof process.stderr.write);
    vi.spyOn(console, 'log').mockImplementation((...args) => { printed += `${args.join(' ')}\n`; });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it('starts the missing agents, as members of the swarm', async () => {
    await swarm('init', '--max-agents', '5');
    await spawn('first');

    const result = await swarm('scale', '--agents', '3');

    expect(result).toMatchObject({ success: true, data: { agents: 3, delta: 2 } });
    expect(live().map((a) => a.agentType)).toEqual(['coder', 'worker', 'worker']);
    expect((await callMCPTool<{ agentCount: number }>('swarm_status', {})).agentCount).toBe(3);
    expect(activityCount()).toBe(3);
  });

  it('stops the idle agents that joined last, and none of another swarm', async () => {
    await spawn('outsider');
    await swarm('init');
    await spawn('a1');
    await spawn('a2');
    await spawn('a3');
    await spawn('a4');
    edit('a4', { status: 'busy' });

    const result = await swarm('scale', '--agents', '2');

    expect(result).toMatchObject({ success: true, data: { agents: 2, delta: -2 } });
    expect(live().map((a) => a.agentId)).toEqual(['outsider', 'a1', 'a4']);
    expect(activityCount()).toBe(3);
  });

  it('keeps busy agents and reports the size it reached', async () => {
    await swarm('init');
    await spawn('a1');
    await spawn('a2');
    edit('a2', { status: 'busy' });

    const result = await swarm('scale', '--agents', '0');

    expect(result).toMatchObject({ success: false, exitCode: 1, data: { agents: 1, delta: -1 } });
    expect(live().map((a) => a.agentId)).toEqual(['a2']);
    expect(activityCount()).toBe(1);
    expect(printed).toContain('has 1 agents, not 0: agents that are working were left running');
    expect(printed).not.toContain('scaled to');
  });

  it('leaves Claude Code subagents alone, which are registered as idle while they work', async () => {
    await swarm('init');
    await spawn('a1');
    await spawn('sub');
    edit('sub', { config: { source: 'claude-code-subagent' } });

    expect((await swarm('scale', '--agents', '1')).success).toBe(true);
    expect(live().map((a) => a.agentId)).toEqual(['sub']);
    // The hook that ends a subagent does not lower the count, so it must not be in it.
    expect(activityCount()).toBe(0);
    expect((await swarm('scale', '--agents', '0')).exitCode).toBe(1);
    expect(live().map((a) => a.agentId)).toEqual(['sub']);
  });

  it('changes nothing when the swarm already has that many', async () => {
    await swarm('init');
    await swarm('scale', '--agents', '2');
    const agents = live();

    expect(await swarm('scale', '--agents', '2')).toMatchObject({ success: true, data: { delta: 0 } });
    expect(live()).toEqual(agents);
  });

  it.each([
    ['is refused', async () => ({ success: false, error: 'store is busy' })],
    ['throws', async () => { throw new Error('store is busy'); }],
  ])('reports how far it got when a spawn %s', async (_, failing) => {
    await swarm('init');
    const tool = agentTools.find((t) => t.name === 'agent_spawn')!;
    const real = tool.handler;
    let calls = 0;
    vi.spyOn(tool, 'handler').mockImplementation((...args) => (++calls === 3 ? failing() : real(...args)));

    const result = await swarm('scale', '--agents', '4');

    expect(result).toMatchObject({ success: false, exitCode: 1, data: { agents: 2, delta: 2 } });
    expect(printed).toMatch(/has 2 agents, not 4: .*store is busy/);
    expect(live()).toHaveLength(2);
  });

  it('two commands at once do not add up', async () => {
    await swarm('init');

    await Promise.all([swarm('scale', '--agents', '4'), swarm('scale', '--agents', '4')]);

    // Each command looks again before it spawns, so at most its last spawn is one too many.
    expect(live().length).toBeLessThanOrEqual(5);
  });

  it('with --type, counts and changes only that type', async () => {
    await swarm('init');
    await spawn('c1', 'coder');
    await spawn('t1', 'tester');
    await spawn('t2', 'tester');

    expect((await swarm('scale', '--agents', '2', '--type', 'coder')).success).toBe(true);
    expect(live().map((a) => a.agentType).sort()).toEqual(['coder', 'coder', 'tester', 'tester']);

    expect((await swarm('scale', '--agents', '1', '-t', 'tester')).success).toBe(true);
    expect(live().map((a) => a.agentType).sort()).toEqual(['coder', 'coder', 'tester']);
  });

  it('refuses to go past maxAgents and starts none', async () => {
    await swarm('init', '--max-agents', '3');
    await spawn('c1', 'coder');
    await spawn('t1', 'tester');

    expect((await swarm('scale', '--agents', '3', '--type', 'coder')).exitCode).toBe(1);

    expect(live()).toHaveLength(2);
    expect(printed).toContain('has 2 of at most 3 agents');
    expect((await swarm('scale', '--agents', '3')).success).toBe(true);
  });

  it('can shrink a swarm that is over maxAgents', async () => {
    await swarm('init', '--max-agents', '1');
    await spawn('a1');
    for (const id of ['a2', 'a3']) {
      await spawn(id, 'coder', 'elsewhere');
      const path = join(dir, '.claude-flow', 'swarm', 'swarm-state.json');
      const store = JSON.parse(readFileSync(path, 'utf-8'));
      store.swarms[json('.swarm', 'state.json').id].agents.push(id);
      writeFileSync(path, JSON.stringify(store));
    }

    expect((await swarm('scale', '--agents', '2')).success).toBe(true);
    expect(live().map((a) => a.agentId)).toEqual(['a1', 'a2']);
  });

  it('scales the swarm named on the command line', async () => {
    await swarm('init');
    const older = json('.swarm', 'state.json').id;
    await swarm('init');

    expect((await swarm('scale', older, '--agents', '2')).success).toBe(true);

    expect((await callMCPTool<{ agentCount: number }>('swarm_status', { swarmId: older })).agentCount).toBe(2);
    expect(live()).toHaveLength(2);
  });

  it('works on the swarm that `swarm start` created', async () => {
    await swarm('start', '--objective', 'Build an API');

    expect((await swarm('scale', '--agents', '2')).success).toBe(true);
    expect(live()).toHaveLength(2);

    expect((await swarm('stop', 'swarm-typo', '--force')).exitCode).toBe(1);
    expect(live()).toHaveLength(2);

    expect((await swarm('stop', '--force')).success).toBe(true);
    expect(live()).toHaveLength(0);
    expect(activityCount()).toBe(0);
  });

  it('fails for a swarm that is stopped or unknown', async () => {
    await swarm('init');
    const { id } = json('.swarm', 'state.json');
    await spawn('a1');
    await callMCPTool('swarm_shutdown', { swarmId: id });

    expect((await swarm('scale', id, '--agents', '2')).exitCode).toBe(1);
    expect(printed).toContain(`Swarm ${id} is stopped`);
    expect((await swarm('scale', 'swarm-nope', '--agents', '2')).exitCode).toBe(1);
    expect(printed).toContain('Swarm swarm-nope not found');
    expect(live()).toHaveLength(0);
  });

  it.each(['1.5', '-1', 'many'])('rejects --agents %s', async (agents) => {
    await swarm('init');
    await spawn('a1');

    expect((await swarm('scale', '--agents', agents)).exitCode).toBe(1);
    expect(live()).toHaveLength(1);
  });
});
