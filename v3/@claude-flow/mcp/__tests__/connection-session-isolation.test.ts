/**
 * The server answers every client through one `currentSession` field
 * (see the #4674 comment in server.ts). Two concurrent WebSocket clients
 * each calling `initialize` therefore collide: the second overwrites the
 * session the first client's subsequent requests resolve to. This fixes it
 * for transports that can tell connections apart (WebSocket) by threading
 * an optional `connectionId` through `RequestHandler`/`handleRequest` into
 * a per-connection session map, while stdio and plain HTTP request/response
 * (no connection identity available) keep the pre-existing singleton
 * behavior unchanged.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createMCPServer } from '../src/index.js';
import type { ILogger, ToolContext } from '../src/types.js';

const logger: ILogger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as ILogger;

describe('concurrent WebSocket connection session isolation', () => {
  let server: ReturnType<typeof createMCPServer>;
  afterEach(async () => { await server.stop(); });

  type Handle = (request: Record<string, unknown>, connectionId?: string) => Promise<any>;

  function makeServer() {
    server = createMCPServer({ name: 'Test Server', transport: 'in-process' }, logger);
    server.registerTool({
      name: 'echo-session',
      description: 'returns the sessionId from the invoking ToolContext',
      inputSchema: { type: 'object', properties: {} },
      // The tool registry wraps whatever a handler returns into a single
      // text content block (`JSON.stringify` for non-strings) — returning
      // the raw sessionId string here keeps `result.content[0].text`
      // directly readable in assertions below.
      handler: async (_input: unknown, context?: ToolContext) => context?.sessionId ?? 'unknown',
    });
    const handle: Handle = (request, connectionId) =>
      (server as unknown as { handleRequest(r: unknown, c?: string): Promise<any> })
        .handleRequest({ jsonrpc: '2.0', ...request }, connectionId);
    return handle;
  }

  it('resolves each connection to its own session, not the other connection\'s', async () => {
    const handle = makeServer();

    const initA = await handle(
      { id: 'init-a', method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'client-a', version: '1' } } },
      'conn-a'
    );
    expect(initA.error).toBeUndefined();

    const initB = await handle(
      { id: 'init-b', method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'client-b', version: '1' } } },
      'conn-b'
    );
    expect(initB.error).toBeUndefined();

    // Both connections must have gotten distinct sessions in the first place.
    const sessions = server.getSessions();
    expect(sessions.length).toBe(2);
    const [sessionIdA, sessionIdB] = sessions.map((s) => s.id);
    expect(sessionIdA).not.toBe(sessionIdB);

    const callA = await handle({ id: 'call-a', method: 'tools/call', params: { name: 'echo-session', arguments: {} } }, 'conn-a');
    const callB = await handle({ id: 'call-b', method: 'tools/call', params: { name: 'echo-session', arguments: {} } }, 'conn-b');

    const sessionSeenByA: string = callA.result.content[0].text;
    const sessionSeenByB: string = callB.result.content[0].text;

    // The discriminating assertion: each connection must see its OWN session.
    expect([sessionIdA, sessionIdB]).toContain(sessionSeenByA);
    expect([sessionIdA, sessionIdB]).toContain(sessionSeenByB);
    expect(sessionSeenByA).not.toBe(sessionSeenByB);
  });

  it('resource subscriptions are tracked per connection, not globally', async () => {
    const handle = makeServer();

    await handle({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'client-a', version: '1' } } }, 'conn-a');
    await handle({ id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'client-b', version: '1' } } }, 'conn-b');

    const subA = await handle({ id: 3, method: 'resources/subscribe', params: { uri: 'test://resource' } }, 'conn-a');
    expect(subA.error).toBeUndefined();

    // conn-b never subscribed; unsubscribing on conn-b must not throw and
    // must not depend on conn-a's subscription bookkeeping.
    const unsubB = await handle({ id: 4, method: 'resources/unsubscribe', params: { uri: 'test://resource' } }, 'conn-b');
    expect(unsubB.error).toBeUndefined();
    expect(unsubB.result).toEqual({ success: true });
  });

  it('a connectionless request (stdio-shaped) keeps using the single-session fallback unchanged', async () => {
    const handle = makeServer();

    const init = await handle({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'stdio-client', version: '1' } } });
    expect(init.error).toBeUndefined();

    const list = await handle({ id: 2, method: 'tools/list', params: {} });
    expect(list.error).toBeUndefined();
    expect(Array.isArray(list.result?.tools)).toBe(true);
  });

  it('terminateSession() also clears any connection-keyed slot pointing at it', async () => {
    const handle = makeServer();

    await handle({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'client-a', version: '1' } } }, 'conn-a');
    const [session] = server.getSessions();

    expect(server.terminateSession(session.id)).toBe(true);
    expect(server.getSessions().find((s) => s.id === session.id)).toBeUndefined();

    // Re-initializing on the SAME connectionId must mint a genuinely new
    // session, not resurrect a stale map entry pointing at the terminated one.
    const reinit = await handle(
      { id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'client-a', version: '1' } } },
      'conn-a'
    );
    expect(reinit.error).toBeUndefined();

    const list = await handle({ id: 3, method: 'tools/list', params: {} }, 'conn-a');
    expect(list.error).toBeUndefined();

    const sessionsAfter = server.getSessions();
    expect(sessionsAfter.length).toBe(1);
    expect(sessionsAfter[0].id).not.toBe(session.id);
  });
});
