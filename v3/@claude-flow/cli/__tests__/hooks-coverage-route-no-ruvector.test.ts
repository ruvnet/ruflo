/**
 * `hooks coverage-route` read `ctx.flags['no-ruvector']`, but the parser turns
 * `--no-ruvector` into `ruvector = false` and stores long flags under their
 * camelCase keys, so the key it read was never set and `useRuvector` was
 * always true.
 *
 * Runs the real parser and the real `coverage-route` action; only the MCP
 * call is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/mcp-client.js', () => ({
  callMCPTool: vi.fn(),
  MCPClientError: class extends Error {},
}));

import { hooksCommand } from '../src/commands/hooks.js';
import { callMCPTool } from '../src/mcp-client.js';
import { CommandParser } from '../src/parser.js';
import { output } from '../src/output.js';
import type { CommandContext } from '../src/types.js';

const cwd = process.cwd();
let dir: string;

beforeEach(() => {
  // Empty directory: no coverage report on disk, so the action goes to MCP.
  dir = mkdtempSync(join(tmpdir(), 'hooks-coverage-route-'));
  process.chdir(dir);
  vi.mocked(callMCPTool).mockReset().mockResolvedValue({ success: true });
  vi.spyOn(output, 'printJson').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

async function run(argv: string[]) {
  const parser = new CommandParser();
  parser.registerCommand(hooksCommand);
  const { flags } = parser.parse(['hooks', 'coverage-route', '-t', 'fix auth bug', '--format', 'json', ...argv]);
  const command = hooksCommand.subcommands!.find(c => c.name === 'coverage-route')!;
  return command.action!({ args: [], flags, cwd: dir, interactive: false } as unknown as CommandContext);
}

describe('hooks coverage-route --no-ruvector', () => {
  it.each([
    [[], true],
    [['--no-ruvector'], false],
  ])('argv %j sends useRuvector=%s', async (argv, useRuvector) => {
    const result = await run(argv);

    expect(result?.success).toBe(true);
    expect(callMCPTool).toHaveBeenCalledWith('hooks_coverage-route', {
      task: 'fix auth bug',
      threshold: 80,
      useRuvector,
    });
  });
});
