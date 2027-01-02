/**
 * `task create`, `task retry`, `task status` and `task assign --unassign`
 * reported success when the tool refused them, `task assign --agent` crashed on
 * an unknown task, and `task create|cancel|assign|retry --format json` printed
 * text before the document.
 *
 * Runs the real parser, actions, task tools and output formatter on a task
 * store in a temporary folder, and captures stdout and stderr.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ cwd: '' }));
vi.mock('../src/mcp-tools/types.js', () => ({ getProjectCwd: () => state.cwd }));
vi.mock('../src/mcp-client.js', async () => {
  const { taskTools } = await import('../src/mcp-tools/task-tools.js');
  return {
    MCPClientError: class extends Error {},
    callMCPTool: async (name: string, input: Record<string, unknown>) =>
      taskTools.find(tool => tool.name === name)!.handler(input),
  };
});

import { resolveTargetCommand } from '../src/command-resolution.js';
import { taskCommand } from '../src/commands/task.js';
import { CommandParser } from '../src/parser.js';

const storePath = () => join(state.cwd, '.claude-flow', 'tasks', 'store.json');
const storedTasks = () => Object.keys(JSON.parse(readFileSync(storePath(), 'utf8')).tasks);

beforeEach(() => {
  state.cwd = mkdtempSync(join(tmpdir(), 'ruflo-task-commands-'));
  for (const folder of ['agents', 'tasks']) mkdirSync(join(state.cwd, '.claude-flow', folder), { recursive: true });
  writeFileSync(join(state.cwd, '.claude-flow', 'agents', 'store.json'), JSON.stringify({
    agents: { coder: { agentId: 'coder', status: 'idle', currentTask: null } },
  }));
  const task = { taskId: 'task-1', type: 'testing', description: 'write tests', priority: 'normal', status: 'pending', progress: 0, assignedTo: [], tags: [], createdAt: '2027-01-01T00:00:00.000Z', startedAt: null, completedAt: null };
  writeFileSync(storePath(), JSON.stringify({ tasks: { 'task-1': task }, version: '3.0.0' }));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(state.cwd, { recursive: true, force: true });
});

/** Runs `task <argv>` without a terminal and returns everything it wrote. */
async function run(...argv: string[]) {
  const parser = new CommandParser();
  parser.registerCommand(taskCommand);
  const { command, flags, positional } = parser.parse(['task', ...argv]);
  const { target, args } = resolveTargetCommand(taskCommand, command, positional);

  const written = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr'] as const) {
    vi.spyOn(process[stream], 'write').mockImplementation((chunk) => {
      written[stream] += String(chunk);
      return true;
    });
  }
  const result = await target.action!({ args, flags, cwd: state.cwd, interactive: false });
  vi.mocked(process.stdout.write).mockRestore();
  vi.mocked(process.stderr.write).mockRestore();
  return { ...written, result };
}

const CREATE = ['create', '-t', 'testing', '-d', 'write more tests'];

describe('a refused task command fails', () => {
  it.each([
    { argv: [...CREATE, '--assign', 'ghost'], error: 'ghost' },
    { argv: ['retry', 'task-9'], error: 'Task not found' },
    { argv: ['assign', 'task-9', '--agent', 'coder'], error: 'Task not found' },
    { argv: ['assign', 'task-9', '--unassign'], error: 'Task not found' },
    { argv: ['cancel', 'task-9'], error: 'Task not found' },
    { argv: ['status', 'bad;id'], error: 'disallowed characters' },
  ])('$argv', async ({ argv, error }) => {
    const text = await run(...argv);
    expect(text.result).toMatchObject({ success: false, exitCode: 1 });
    expect(text.stderr).toContain(error);
    expect(text.stdout.trim()).toBe('');

    const json = await run(...argv, '--format', 'json');
    expect(json.result).toMatchObject({ success: false, exitCode: 1 });
    expect(JSON.parse(json.stdout)).toMatchObject({ success: false, error: expect.stringContaining(error) });

    expect(storedTasks()).toEqual(['task-1']);
  });
});

describe('a task command that works', () => {
  it.each([
    { argv: CREATE, document: { type: 'testing', status: 'pending' }, text: 'Task created: task-' },
    { argv: ['assign', 'task-1', '--agent', 'coder'], document: { taskId: 'task-1', assignedTo: ['coder'] }, text: 'Task task-1 assigned to coder' },
    { argv: ['assign', 'task-1', '--unassign'], document: { taskId: 'task-1', assignedTo: [] }, text: 'Task task-1 unassigned' },
    { argv: ['retry', 'task-1'], document: { taskId: 'task-1', previousStatus: 'pending' }, text: 'Task task-1 retried' },
    { argv: ['cancel', 'task-1'], document: { taskId: 'task-1', previousStatus: 'pending' }, text: 'Task task-1 cancelled' },
  ])('$argv', async ({ argv, document, text }) => {
    const store = readFileSync(storePath(), 'utf8');
    const json = await run(...argv, '--format', 'json');
    expect(JSON.parse(json.stdout)).toMatchObject(document);
    expect(json.stdout).toMatch(/^\{/);
    expect(json.result).toMatchObject({ success: true });

    writeFileSync(storePath(), store);
    const plain = await run(...argv);
    expect(plain.stdout).toContain(text);
    expect(plain.result).toMatchObject({ success: true });
  });
});
