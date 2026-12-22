import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  callMCPTool: vi.fn(),
}));

vi.mock('../src/mcp-client.js', () => ({
  callMCPTool: mocks.callMCPTool,
  MCPClientError: class MCPClientError extends Error {},
}));

vi.mock('../src/output.js', () => ({
  output: new Proxy({}, {
    get: (_target, name) => name === 'createSpinner'
      ? () => ({ start() {}, succeed() {}, fail() {}, setText() {} })
      : (value: unknown) => value,
  }),
}));

import { startCommand } from '../src/commands/start.js';

let workspace: string;

beforeEach(() => {
  vi.clearAllMocks();
  workspace = mkdtempSync(join(tmpdir(), 'start-config-inline-comment-'));
  mkdirSync(join(workspace, '.claude-flow'));
  mocks.callMCPTool.mockImplementation(async (name: string, input: Record<string, unknown>) => {
    if (name === 'swarm_init') {
      return { swarmId: 'test-swarm', topology: input.topology, initializedAt: new Date().toISOString(), config: {} };
    }
    if (name === 'mcp_start') {
      return { serverId: 'test-mcp', port: input.port, transport: input.transport, startedAt: new Date().toISOString() };
    }
    if (name === 'swarm_health') return { status: 'healthy', checks: [] };
    throw new Error(`Unexpected MCP tool: ${name}`);
  });
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe('start config inline comments', () => {
  it.each([
    ['an inline comment', ['mcp:', '  autoStart: true', '  port: 4100 # local MCP port', ''].join('\n')],
    ['an inline comment with CRLF input', ['mcp:', '  autoStart: true', '  port: 4100 # local MCP port', ''].join('\r\n')],
    ['a comment-only nested-map value', ['mcp: # settings', '  autoStart: true', '  port: 4100', ''].join('\n')],
  ])('uses a numeric mcp.port with %s', async (_name, config) => {
    writeFileSync(join(workspace, '.claude-flow', 'config.yaml'), config);

    const result = await startCommand.action!({
      args: [],
      flags: { _: [] },
      cwd: workspace,
      interactive: false,
    });

    expect(result.success).toBe(true);
    const mcpStart = mocks.callMCPTool.mock.calls.find(([name]) => name === 'mcp_start');
    expect(mcpStart?.[1]).toMatchObject({ port: 4100 });
  });

  it.each([
    ['strips a plain scalar comment', 'mesh # preferred', 'mesh'],
    ['preserves a double-quoted hash', '"hierarchical # x" # trailing', 'hierarchical # x'],
    ['preserves a single-quoted hash', "'mesh # preferred' # trailing", "'mesh # preferred'"],
    ['keeps an unseparated hash', 'a#b # trailing', 'a#b'],
    ['strips a comment after an apostrophe', "team's swarm # main", "team's swarm"],
    ['strips a comment after embedded double quotes', 'mesh-"v2" # comment', 'mesh-"v2"'],
    // The simple parser removes double-quote delimiters but intentionally does not unescape \".
    ['preserves an escaped quote in a double-quoted scalar', '"a \\" # b" # c', 'a \\" # b'],
    ['preserves doubled single quotes in a single-quoted scalar', "'it''s # x' # c", "'it''s # x'"],
    ['strips a comment after a tab', 'mesh\t# c', 'mesh'],
    ['keeps a hash adjacent to a double-quoted scalar', '"x"#y', '"x"#y'],
    ['keeps a hash adjacent to a single-quoted scalar', "'x'#y", "'x'#y"],
    ['uses the default for a value beginning with a comment', '# comment', 'hierarchical-mesh'],
    ['leaves a scalar without a comment unchanged', 'ring', 'ring'],
  ])('%s', async (_name, configured, expected) => {
    writeFileSync(join(workspace, '.claude-flow', 'config.yaml'), [
      '# full-line comment',
      'swarm:',
      `  topology: ${configured}`,
      'mcp:',
      '  autoStart: false',
      '',
    ].join('\n'));

    const result = await startCommand.action!({
      args: [],
      flags: { _: [] },
      cwd: workspace,
      interactive: false,
    });

    expect(result.success).toBe(true);
    const swarmInit = mocks.callMCPTool.mock.calls.find(([name]) => name === 'swarm_init');
    expect(swarmInit?.[1]).toMatchObject({ topology: expected });
  });
});
