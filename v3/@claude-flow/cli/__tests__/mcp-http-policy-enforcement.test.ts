/**
 * The HTTP/WebSocket transport must apply the same McpPolicy gate as the
 * stdio `tools/call` path (capability denials, call budget, output scan).
 * Before the fix the HTTP handlers called callMCPTool directly, so
 * RUFLO_MCP_ENFORCE_POLICY only constrained stdio clients.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

const callMCPTool = vi.fn(async () => ({ ok: true }));
vi.mock('../src/mcp-client.js', () => ({
  listMCPTools: () => [
    { name: 'terminal_execute', description: 'shell', inputSchema: {} },
    { name: 'demo_tool', description: 'demo', inputSchema: {} },
  ],
  hasTool: () => true,
  callMCPTool,
}));

let registered: Array<{ name: string; handler: (i: unknown, c?: { sessionId?: string }) => Promise<unknown> }> = [];
vi.mock('@claude-flow/mcp', () => ({
  createMCPServer: () => ({
    registerTools: (tools: typeof registered) => {
      registered = tools;
      return { registered: tools.map(t => t.name), failed: [] };
    },
    start: async () => {},
  }),
}));

import {
  resetPolicyEnforcerState,
  setAuditLogPathForTesting,
} from '../src/mcp-tools/policy-enforcer.js';

async function httpHandlers() {
  const { MCPServerManager } = await import('../src/mcp-server.js');
  const server = new (MCPServerManager as any)({ transport: 'http', host: '127.0.0.1', port: 0 });
  await server.startHttpServer();
  const byName = (n: string) => registered.find(t => t.name === n)!.handler;
  return byName;
}

describe('MCP HTTP transport — McpPolicy enforcement', () => {
  const ORIGINAL_ENV = process.env.RUFLO_MCP_ENFORCE_POLICY;

  beforeEach(() => {
    resetPolicyEnforcerState();
    setAuditLogPathForTesting(path.join(os.tmpdir(), `mcp-http-audit-${randomUUID()}.jsonl`));
    callMCPTool.mockClear();
    registered = [];
  });
  afterEach(() => {
    if (ORIGINAL_ENV === undefined) delete process.env.RUFLO_MCP_ENFORCE_POLICY;
    else process.env.RUFLO_MCP_ENFORCE_POLICY = ORIGINAL_ENV;
    setAuditLogPathForTesting(null);
    vi.restoreAllMocks();
  });

  it('flag unset: HTTP calls pass straight through (unchanged)', async () => {
    delete process.env.RUFLO_MCP_ENFORCE_POLICY;
    const handler = await httpHandlers();
    await expect(handler('terminal_execute')({ command: 'true' }, { sessionId: 's0' })).resolves.toEqual({ ok: true });
    expect(callMCPTool).toHaveBeenCalledTimes(1);
  });

  it('allowShell:false denies terminal_execute over HTTP and never reaches the tool', async () => {
    process.env.RUFLO_MCP_ENFORCE_POLICY = '1';
    const mod = await import('../src/mcp-tools/policy-enforcer.js');
    vi.spyOn(mod, 'loadMcpPolicy').mockReturnValue({ allowShell: false });
    const handler = await httpHandlers();
    await expect(handler('terminal_execute')({ command: 'true' }, { sessionId: 's1' })).rejects.toThrow(/Policy denied/);
    expect(callMCPTool).not.toHaveBeenCalled();
  });

  it('missing policy fails closed over HTTP', async () => {
    process.env.RUFLO_MCP_ENFORCE_POLICY = '1';
    const mod = await import('../src/mcp-tools/policy-enforcer.js');
    vi.spyOn(mod, 'loadMcpPolicy').mockReturnValue(null);
    const handler = await httpHandlers();
    await expect(handler('demo_tool')({}, { sessionId: 's2' })).rejects.toThrow(/Policy denied.*failing closed/);
    expect(callMCPTool).not.toHaveBeenCalled();
  });

  it('maxToolCallsPerTurn budget applies to HTTP sessions', async () => {
    process.env.RUFLO_MCP_ENFORCE_POLICY = '1';
    const mod = await import('../src/mcp-tools/policy-enforcer.js');
    vi.spyOn(mod, 'loadMcpPolicy').mockReturnValue({ maxToolCallsPerTurn: 1 });
    const handler = await httpHandlers();
    await expect(handler('demo_tool')({}, { sessionId: 's3' })).resolves.toEqual({ ok: true });
    await expect(handler('demo_tool')({}, { sessionId: 's3' })).rejects.toThrow(/Policy denied/);
    expect(callMCPTool).toHaveBeenCalledTimes(1);
  });

  it('scanToolOutput reject blocks the HTTP result', async () => {
    process.env.RUFLO_MCP_ENFORCE_POLICY = '1';
    const mod = await import('../src/mcp-tools/policy-enforcer.js');
    vi.spyOn(mod, 'loadMcpPolicy').mockReturnValue({ scanToolOutput: true });
    vi.spyOn(mod, 'scanToolOutput').mockResolvedValue({ content: '', action: 'reject', highest: 'critical' } as any);
    const handler = await httpHandlers();
    await expect(handler('demo_tool')({}, { sessionId: 's4' })).rejects.toThrow(/tool output rejected/);
  });

  it('scanToolOutput redaction is returned to the HTTP caller', async () => {
    process.env.RUFLO_MCP_ENFORCE_POLICY = '1';
    const mod = await import('../src/mcp-tools/policy-enforcer.js');
    vi.spyOn(mod, 'loadMcpPolicy').mockReturnValue({ scanToolOutput: true });
    vi.spyOn(mod, 'scanToolOutput').mockResolvedValue({ content: '[REDACTED]', action: 'redact', highest: 'high' } as any);
    const handler = await httpHandlers();
    await expect(handler('demo_tool')({}, { sessionId: 's5' })).resolves.toBe('[REDACTED]');
  });
});
