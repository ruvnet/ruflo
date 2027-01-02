/**
 * Follow-up to #5737 (#5736): `hive-mind work` exited 0 for an unknown task and
 * ran the task in Claude Code although `task_assign` refused the worker.
 * `join`, `leave` and `broadcast` had no `--format json` document, and a refused
 * `spawn` (and those three) printed text instead of the tool's answer.
 *
 * Runs the real parser, actions, hive-mind and task tools and output formatter
 * on a hive in a temporary folder, and captures stdout and stderr.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ cwd: '' }));
vi.mock('../src/mcp-tools/types.js', () => ({ getProjectCwd: () => state.cwd }));
vi.mock('../src/ruvector/graph-backend.js', () => ({ addNode: vi.fn() }));
vi.mock('../src/mcp-client.js', async () => {
  const { hiveMindTools } = await import('../src/mcp-tools/hive-mind-tools.js');
  const { taskTools } = await import('../src/mcp-tools/task-tools.js');
  const tools = [...hiveMindTools, ...taskTools];
  return {
    MCPClientError: class extends Error {},
    callMCPTool: async (name: string, input: Record<string, unknown>) => {
      const tool = tools.find(candidate => candidate.name === name);
      if (!tool) throw new Error(`Unexpected tool: ${name}`);
      return tool.handler(input);
    },
  };
});

import { resolveTargetCommand } from '../src/command-resolution.js';
import { hiveMindCommand } from '../src/commands/hive-mind.js';
import { workOnce } from '../src/commands/hive-mind-worker.js';
import { agentTools } from '../src/mcp-tools/agent-tools.js';
import { hiveMindTools } from '../src/mcp-tools/hive-mind-tools.js';
import { taskTools } from '../src/mcp-tools/task-tools.js';
import { CommandParser } from '../src/parser.js';

const statePath = () => join(state.cwd, '.claude-flow', 'hive-mind', 'state.json');
const hiveState = () => readFileSync(statePath(), 'utf8');
const call = (name: string, input: Record<string, unknown> = {}) =>
  [...hiveMindTools, ...taskTools, ...agentTools].find(candidate => candidate.name === name)!.handler(input) as Promise<Record<string, unknown>>;

beforeEach(() => {
  state.cwd = mkdtempSync(join(tmpdir(), 'ruflo-hive-commands-5736-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(state.cwd, { recursive: true, force: true });
});

/** Runs `hive-mind <argv>` without a terminal and returns everything it wrote. */
async function run(...argv: string[]) {
  const parser = new CommandParser();
  parser.registerCommand(hiveMindCommand);
  const { command, flags, positional } = parser.parse(['hive-mind', ...argv]);
  const { target, args } = resolveTargetCommand(hiveMindCommand, command, positional);

  const written = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr'] as const) {
    vi.spyOn(process[stream], 'write').mockImplementation((chunk) => {
      written[stream] += String(chunk);
      return true;
    });
  }
  try {
    const result = await target.action!({ args, flags, cwd: state.cwd, interactive: false });
    return { ...written, result };
  } finally {
    vi.mocked(process.stdout.write).mockRestore();
    vi.mocked(process.stderr.write).mockRestore();
  }
}

describe('a refused spawn, join, leave or broadcast', () => {
  it.each([
    { argv: ['spawn'], error: 'not initialized' },
    { argv: ['join', 'worker-1'], error: 'not initialized' },
    { argv: ['leave', 'worker-1'], error: 'not in hive' },
    { argv: ['broadcast', '-m', 'hello'], error: 'not initialized' },
  ])('$argv prints the reason, and only the answer with --format json', async ({ argv, error }) => {
    const text = await run(...argv);
    expect(text.result).toMatchObject({ success: false, exitCode: 1 });
    expect(text.stderr).toContain(error);
    expect(text.stdout.trim()).toBe('');

    const json = await run(...argv, '--format', 'json');
    expect(json.result).toMatchObject({ success: false, exitCode: 1 });
    expect(JSON.parse(json.stdout)).toMatchObject({ success: false, error: expect.stringContaining(error) });
  });
});

describe('join, leave and broadcast with --format json', () => {
  it('print only the document', async () => {
    await call('hive-mind_init');
    expect(await call('agent_spawn', { agentId: 'worker-1', agentType: 'worker', model: 'sonnet' })).toMatchObject({ success: true });

    for (const [argv, document] of [
      [['join', 'worker-1'], { success: true, agentId: 'worker-1' }],
      [['broadcast', '-m', 'hello'], { success: true }],
      [['leave', 'worker-1'], { success: true, agentId: 'worker-1' }],
    ] as const) {
      const json = await run(...argv, '--format', 'json');
      expect(json.result).toMatchObject({ success: true });
      expect(json.stdout).toMatch(/^\{/);
      expect(JSON.parse(json.stdout)).toMatchObject(document);
    }
  });
});

describe('hive-mind work', () => {
  beforeEach(async () => {
    await call('hive-mind_init');
  });

  it('fails on an unknown task', async () => {
    const text = await run('work', '--task', 'task-9');
    expect(text.result).toMatchObject({ success: false, exitCode: 1 });
    expect(text.stderr).toContain('Task not found');

    const json = await run('work', '--task', 'task-9', '--format', 'json');
    expect(json.result).toMatchObject({ success: false, exitCode: 1 });
    expect(JSON.parse(json.stdout)).toMatchObject({ dispatched: false, refused: true, reason: 'Task not found' });
  });

  it('does not run the task when the worker is refused', async () => {
    const created = await call('task_create', { type: 'hive-mind', description: 'list files', tags: ['hive-mind'] });
    const before = hiveState();
    const runner = vi.fn();

    const r = await workOnce({ cwd: state.cwd, mcpConfig: '/x.json', runner, taskId: created.taskId as string, workerId: 'ghost' });

    expect(r).toMatchObject({ dispatched: false, refused: true, reason: expect.stringContaining('ghost') });
    expect(runner).not.toHaveBeenCalled();
    expect(await call('task_status', { taskId: created.taskId })).toMatchObject({ status: 'pending' });
    expect(hiveState()).toBe(before);
  });
});
