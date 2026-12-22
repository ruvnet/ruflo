import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createHash } from 'node:crypto';

import { HttpTransport } from '../src/transport/http.js';
import type { ILogger, MCPRequest } from '../src/types.js';

/**
 * Dream Cycle 2026-12-16 candidate: `ToolContext`/`MCPRequest` gained an
 * optional `callerId` so a `ToolAuthorizer` (`tool-registry.ts`) can tell two
 * distinct authenticated callers apart. Before this, every call looked
 * identical to an authorizer regardless of which configured token made it —
 * see arXiv:2603.07473 ("Caller Identity Confusion in MCP-Based AI Systems").
 */

const TOKEN_A = 'alpha-caller-token-aaaaaaaaaaaa';
const TOKEN_B = 'bravo-caller-token-bbbbbbbbbbbb';
const RPC = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'system_info' } };

const logger: ILogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let transport: HttpTransport | undefined;
let seen: MCPRequest[];
let base: string;

async function start(auth: unknown): Promise<void> {
  seen = [];
  transport = new HttpTransport(logger, { host: '127.0.0.1', port: 0, auth: auth as never });
  transport.onRequest(async (r) => {
    seen.push(r);
    return { jsonrpc: '2.0', id: r.id, result: { ok: true } };
  });
  await transport.start();
  const port = ((transport as unknown as { server: Server }).server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
}

const post = (headers: Record<string, string> = {}) =>
  fetch(`${base}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(RPC),
  });

afterEach(async () => {
  await transport?.stop();
  transport = undefined;
});

describe('MCPRequest.callerId (HTTP /rpc)', () => {
  it('two distinct valid tokens produce two distinct, defined callerIds', async () => {
    await start({ enabled: true, method: 'token', tokens: [TOKEN_A, TOKEN_B] });
    await post({ authorization: `Bearer ${TOKEN_A}` });
    await post({ authorization: `Bearer ${TOKEN_B}` });
    expect(seen).toHaveLength(2);
    expect(seen[0].callerId).toBeDefined();
    expect(seen[1].callerId).toBeDefined();
    expect(seen[0].callerId).not.toBe(seen[1].callerId);
  });

  it('the same token produces the same callerId across separate requests (stable identity)', async () => {
    await start({ enabled: true, method: 'token', tokens: [TOKEN_A, TOKEN_B] });
    await post({ authorization: `Bearer ${TOKEN_A}` });
    await post({ authorization: `Bearer ${TOKEN_A}` });
    expect(seen[0].callerId).toBe(seen[1].callerId);
  });

  it('callerId is derived (sha256-prefix) and never the raw token or its full digest', async () => {
    await start({ enabled: true, method: 'token', tokens: [TOKEN_A] });
    await post({ authorization: `Bearer ${TOKEN_A}` });
    const expected = createHash('sha256').update(TOKEN_A, 'utf8').digest('hex').slice(0, 12);
    expect(seen[0].callerId).toBe(expected);
    expect(seen[0].callerId).not.toContain(TOKEN_A);
    expect(seen[0].callerId?.length).toBe(12);
  });

  it('callerId is undefined when auth is disabled (byte-identical legacy behavior)', async () => {
    await start(undefined);
    await post();
    expect(seen[0].callerId).toBeUndefined();
  });

  it('callerId is undefined for auth.enabled=false too', async () => {
    await start({ enabled: false, method: 'none' });
    await post();
    expect(seen[0].callerId).toBeUndefined();
  });

  it('a client cannot plant its own callerId to impersonate another principal (no-auth mode)', async () => {
    await start(undefined);
    const res = await fetch(`${base}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...RPC, callerId: 'forged-admin-identity' }),
    });
    expect(res.status).toBe(200);
    expect(seen[0].callerId).toBeUndefined();
  });

  it('a client cannot plant its own callerId when auth is enabled and its token is valid', async () => {
    await start({ enabled: true, method: 'token', tokens: [TOKEN_A] });
    await fetch(`${base}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN_A}` },
      body: JSON.stringify({ ...RPC, callerId: 'forged-other-caller-id' }),
    });
    const expected = createHash('sha256').update(TOKEN_A, 'utf8').digest('hex').slice(0, 12);
    expect(seen[0].callerId).toBe(expected);
    expect(seen[0].callerId).not.toBe('forged-other-caller-id');
  });
});
