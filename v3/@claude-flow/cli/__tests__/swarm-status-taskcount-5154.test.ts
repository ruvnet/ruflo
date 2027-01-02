/**
 * #5154 — swarm_status reported `taskCount: 0` for a swarm's whole lifetime
 * while task_summary in the same session counted its tasks. It read
 * `swarm.tasks`, which nothing ever writes. taskCount now comes from the task
 * store task_summary reads: tasks task_create stamped with the swarm's id,
 * plus unstamped tasks assigned to one of the swarm's members.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { swarmTools } from '../src/mcp-tools/swarm-tools.js';
import { agentTools } from '../src/mcp-tools/agent-tools.js';
import { taskTools } from '../src/mcp-tools/task-tools.js';
import { systemTools } from '../src/mcp-tools/system-tools.js';

let workspace: string;
const tools = [...swarmTools, ...agentTools, ...taskTools, ...systemTools];
const call = (name: string, input: Record<string, unknown> = {}): Promise<any> =>
  tools.find(tool => tool.name === name)!.handler(input) as Promise<any>;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'swarm-taskcount-5154-'));
  vi.stubEnv('CLAUDE_FLOW_CWD', workspace);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(workspace, { recursive: true, force: true });
});

describe('#5154 swarm_status taskCount follows the task store', () => {
  it('tracks task_create → task_assign → task_complete, with and without swarmId', async () => {
    const { swarmId } = await call('swarm_init', { topology: 'mesh', maxAgents: 3 });
    expect(swarmId).toBeTruthy();
    const { agentId } = await call('agent_spawn', { agentType: 'coder', name: 'solo' });
    expect(agentId).toBeTruthy();

    const status = async () => {
      const byId = await call('swarm_status', { swarmId });
      const latest = await call('swarm_status', {});
      expect(latest.taskCount).toBe(byId.taskCount);
      return byId;
    };

    expect(await status()).toMatchObject({ agentCount: 1, taskCount: 0 });

    const task = await call('task_create', { type: 'feature', description: 'do the thing' });
    expect(task.swarmId).toBe(swarmId);
    expect(await status()).toMatchObject({
      taskCount: 1, tasksByStatus: { pending: 1, in_progress: 0, completed: 0 },
    });

    await call('task_assign', { taskId: task.taskId, agentIds: [agentId] });
    expect(await status()).toMatchObject({
      taskCount: 1, tasksByStatus: { pending: 0, in_progress: 1, completed: 0 },
    });

    await call('task_complete', { taskId: task.taskId, result: { ok: true } });
    const done = await status();
    expect(done).toMatchObject({
      agentCount: 1, taskCount: 1, tasksByStatus: { pending: 0, in_progress: 0, completed: 1 },
    });

    // The same store task_summary reads agrees.
    const summary = await call('task_summary');
    expect(summary).toMatchObject({ total: 1, completed: 1 });
    expect(done.taskCount).toBe(summary.total);
  });

  it('scopes counts to the swarm: another swarm\'s tasks are not counted', async () => {
    const first = (await call('swarm_init', { topology: 'mesh', maxAgents: 3 })).swarmId;
    await call('task_create', { type: 'feature', description: 'first swarm task' });
    const second = (await call('swarm_init', { topology: 'mesh', maxAgents: 3 })).swarmId;
    await call('task_create', { type: 'feature', description: 'second swarm task' });
    await call('task_create', { type: 'feature', description: 'explicit', swarmId: first });

    expect((await call('swarm_status', { swarmId: first })).taskCount).toBe(2);
    expect((await call('swarm_status', { swarmId: second })).taskCount).toBe(1);
    expect((await call('task_summary')).total).toBe(3);
  });

  it('two swarms created in the same millisecond: new tasks and agents go to the later one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
      const first = (await call('swarm_init', { topology: 'mesh', maxAgents: 3 })).swarmId;
      const second = (await call('swarm_init', { topology: 'mesh', maxAgents: 3 })).swarmId;
      expect(second).not.toBe(first);
      const task = await call('task_create', { type: 'feature', description: 'tie' });
      expect(task.swarmId).toBe(second);
      await call('agent_spawn', { agentType: 'coder', name: 'tie' });
      expect((await call('swarm_status', { swarmId: second })).agentCount).toBe(1);
      expect((await call('swarm_status', { swarmId: first })).agentCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a pre-#5154 task (no swarmId) assigned to a swarm member', async () => {
    const { swarmId } = await call('swarm_init', { topology: 'mesh', maxAgents: 3 });
    const { agentId } = await call('agent_spawn', { agentType: 'coder' });
    const now = new Date().toISOString();
    const legacy = (id: string, assignedTo: string[]) => ({
      taskId: id, type: 'feature', description: 'legacy', priority: 'normal', status: 'in_progress',
      progress: 0, assignedTo, tags: [], createdAt: now, startedAt: now, completedAt: null,
    });
    mkdirSync(join(workspace, '.claude-flow', 'tasks'), { recursive: true });
    writeFileSync(join(workspace, '.claude-flow', 'tasks', 'store.json'), JSON.stringify({
      version: '3.0.0',
      tasks: { member: legacy('member', [agentId]), stranger: legacy('stranger', ['someone-else']) },
    }));

    expect(await call('swarm_status', { swarmId })).toMatchObject({
      taskCount: 1, tasksByStatus: { in_progress: 1 },
    });
  });

  it('does not stamp a task when no swarm exists, and refuses a bad swarmId', async () => {
    const task = await call('task_create', { type: 'feature', description: 'no swarm' });
    expect(task.swarmId).toBeUndefined();
    const store = JSON.parse(readFileSync(join(workspace, '.claude-flow', 'tasks', 'store.json'), 'utf8'));
    expect(store.tasks[task.taskId].swarmId).toBeUndefined();

    const bad = await call('task_create', { type: 'feature', description: 'x', swarmId: '../etc' });
    expect(bad.success).toBe(false);

    const unknown = await call('task_create', { type: 'feature', description: 'x', swarmId: 'swarm-nope' });
    expect(unknown).toEqual({ success: false, error: 'Swarm swarm-nope not found' });
    expect((await call('task_summary')).total).toBe(1);
  });
});
