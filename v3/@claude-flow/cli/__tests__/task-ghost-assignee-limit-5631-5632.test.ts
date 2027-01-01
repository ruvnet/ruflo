/**
 * #5631 — task_create and task_update accepted assignee ids that are in no
 * agent store (task_assign already refused them, #4725); task_update also
 * released the real previous owner.
 * #5632 — task_list passed a negative limit to slice(0, limit), dropping tasks
 * from the end instead of refusing.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/mcp-client.js', async () => {
  const { taskTools } = await import('../src/mcp-tools/task-tools.js');
  return {
    MCPClientError: class MCPClientError extends Error {},
    callMCPTool: async (name: string, input: Record<string, unknown>) => {
      const found = taskTools.find(t => t.name === name);
      if (!found) throw new Error(`MCP tool not registered: ${name}`);
      return found.handler(input);
    },
  };
});

import { taskTools } from '../src/mcp-tools/task-tools.js';
import { taskCommand } from '../src/commands/task.js';
import { output } from '../src/output.js';
import type { CommandContext } from '../src/types.js';

const call = (name: string, input: Record<string, unknown>) =>
  taskTools.find(t => t.name === name)!.handler(input) as Promise<Record<string, any>>;

describe('#5631 ghost assignees / #5632 negative limit', () => {
  let dir: string;
  let prevCwd: string | undefined;

  const agentsPath = () => join(dir, '.claude-flow', 'agents', 'store.json');
  const agents = () => JSON.parse(readFileSync(agentsPath(), 'utf-8')).agents;
  const tasks = () => JSON.parse(readFileSync(join(dir, '.claude-flow', 'tasks', 'store.json'), 'utf-8')).tasks;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ruflo-task-5631-'));
    prevCwd = process.env.CLAUDE_FLOW_CWD;
    process.env.CLAUDE_FLOW_CWD = dir;
    mkdirSync(join(dir, '.claude-flow', 'agents'), { recursive: true });
    writeFileSync(agentsPath(), JSON.stringify({
      agents: { w1: { agentId: 'w1', agentType: 'coder', status: 'idle', currentTask: null } },
    }));
    vi.spyOn(output, 'writeln').mockImplementation(() => {});
    vi.spyOn(output, 'printError').mockImplementation(() => {});
    vi.spyOn(output, 'printJson').mockImplementation(() => {});
    vi.spyOn(output, 'printTable').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevCwd === undefined) delete process.env.CLAUDE_FLOW_CWD;
    else process.env.CLAUDE_FLOW_CWD = prevCwd;
    rmSync(dir, { recursive: true, force: true });
  });

  it('task_create refuses an unknown assignee and stores nothing', async () => {
    const r = await call('task_create', { type: 'bugfix', description: 'ghost', assignTo: ['ghost-agent'] });
    expect(r.success).toBe(false);
    expect(r.error).toBe('Agent not found: ghost-agent');
    const l = await call('task_list', { status: 'all' });
    expect(l.total).toBe(0);
  });

  it('task_create lists every unknown id and still accepts a real one', async () => {
    const bad = await call('task_create', { type: 'bugfix', description: 'x', assignTo: ['w1', 'g1', 'g2'] });
    expect(bad.error).toBe('Agents not found: g1, g2');
    const ok = await call('task_create', { type: 'bugfix', description: 'real', assignTo: ['w1'] });
    expect(ok.taskId).toBeTruthy();
    expect(ok.assignedTo).toEqual(['w1']);
  });

  it('task_update refuses an unknown assignee, keeps the owner busy and the task unchanged', async () => {
    const { taskId } = await call('task_create', { type: 'bugfix', description: 'real', assignTo: ['w1'] });
    expect(agents().w1.status).toBe('busy');
    const r = await call('task_update', { taskId, assignTo: ['ghost-agent'], progress: 40 });
    expect(r.success).toBe(false);
    expect(r.error).toBe('Agent not found: ghost-agent');
    expect(tasks()[taskId].assignedTo).toEqual(['w1']);
    expect(tasks()[taskId].progress).toBe(0);
    expect(agents().w1.status).toBe('busy');
    expect(agents().w1.currentTask).toBe(taskId);
  });

  it('task_update with an empty assignTo still unassigns', async () => {
    const { taskId } = await call('task_create', { type: 'bugfix', description: 'real', assignTo: ['w1'] });
    const r = await call('task_update', { taskId, assignTo: [] });
    expect(r.success).toBe(true);
    expect(r.assignedTo).toEqual([]);
  });

  it('task_list refuses a negative or non-finite limit; 0 and positive keep working', async () => {
    for (let i = 0; i < 3; i++) await call('task_create', { type: 'bugfix', description: `t${i}` });
    for (const limit of [-1, -5, Number.NaN, Number.POSITIVE_INFINITY, '2']) {
      const r = await call('task_list', { status: 'all', limit });
      expect(r.success).toBe(false);
      expect(r.error).toBe('limit must be a non-negative number');
    }
    expect((await call('task_list', { status: 'all', limit: 2 })).tasks).toHaveLength(2);
    expect((await call('task_list', { status: 'all', limit: 0 })).tasks).toHaveLength(3);
    expect((await call('task_list', { status: 'all' })).tasks).toHaveLength(3);
  });

  it('`task list --limit -1` exits 1', async () => {
    await call('task_create', { type: 'bugfix', description: 't' });
    const list = taskCommand.subcommands!.find(c => c.name === 'list')!;
    const ctx = { args: [], flags: { all: true, limit: -1, format: 'json' }, cwd: dir, interactive: false } as unknown as CommandContext;
    const res = await list.action!(ctx);
    expect(res).toMatchObject({ success: false, exitCode: 1 });
    expect(output.printError).toHaveBeenCalledWith('limit must be a non-negative number');
  });
});
