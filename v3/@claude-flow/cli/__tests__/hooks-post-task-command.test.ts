import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveTargetCommand } from '../src/command-resolution.js';
import { hooksCommand } from '../src/commands/hooks.js';
import { callMCPTool } from '../src/mcp-client.js';
import { output } from '../src/output.js';
import { CommandParser } from '../src/parser.js';

vi.mock('../src/mcp-client.js', () => ({
  callMCPTool: vi.fn(),
  MCPClientError: class extends Error {},
}));

beforeEach(() => {
  vi.mocked(callMCPTool).mockReset().mockResolvedValue({});
  vi.spyOn(output, 'printInfo').mockImplementation(() => {});
  vi.spyOn(output, 'printJson').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

async function runPostTask(...argv: string[]) {
  const parser = new CommandParser();
  parser.registerCommand(hooksCommand);
  const { command, flags, positional } = parser.parse(['hooks', 'post-task', '--format', 'json', ...argv]);
  const { target, args } = resolveTargetCommand(hooksCommand, command, positional);
  expect(parser.validateFlags(flags, target)).toEqual([]);
  const result = await target.action!({ args, flags, cwd: process.cwd(), interactive: false });
  expect(result?.success).toBe(true);
  expect(callMCPTool).toHaveBeenCalledExactlyOnceWith('hooks_post-task', expect.any(Object));
  return vi.mocked(callMCPTool).mock.calls[0][1]!;
}

describe('hooks post-task CLI routing', () => {
  it('forwards verbatim -t text, storage opt-in, and root depth to MCP', async () => {
    const task = '  compare routing outcomes  ';
    const input = await runPostTask(
      '-t', task, '--agent', 'tester', '--store-results', '--parent-agent-id', 'lead', '--depth', '0',
    );
    expect(input).toMatchObject({
      task, agent: 'tester', storeDecisions: true, parentAgentId: 'lead', depth: 0,
    });
  });

  it('leaves routing and lineage unspecified for a legacy invocation', async () => {
    const input = await runPostTask('--task-id', 'legacy-task');
    expect(input.taskId).toBe('legacy-task');
    expect(input.task).toBeUndefined();
    expect(input.storeDecisions).toBeUndefined();
    expect(input.parentAgentId).toBeUndefined();
    expect(input.depth).toBeUndefined();
  });
});
