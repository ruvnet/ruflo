// Malformed requests must be refused with a 4xx or a JSON-RPC error and must never stop the
// process: an exception escaping the async request handler is an unhandled rejection, which
// ends a Node process. Every escaped error is recorded and fails the test that caused it.
//
// In-process only: 127.0.0.1, port 0, an in-memory store and a fake token verifier. Nothing
// here reaches a deployed service or uses a real credential.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { createAiTeamService, guardRequestHandler, parseJsonRpcBody, parseRequestUrl } from '../src/server.mjs';
import { InMemoryStore } from '../src/store.mjs';
import { TenantVectorMemory } from '../src/vector-memory.mjs';

const escaped = [];
const onEscape = (e) => escaped.push(e);
process.on('uncaughtException', onEscape);
process.on('unhandledRejection', onEscape);
afterEach(() => { assert.deepEqual(escaped.splice(0).map(String), [], 'an error escaped the request handler'); });

const fakeVerify = async (token, _jwks, options) => ({ payload: { iss: 'https://auth.cognitum.one', aud: options.audience,
  sub: 't-user', tenant_id: String(token).split(':')[0], scope: 'team:read team:write team:run' } });

let service, port;
before(async () => {
  const store = new InMemoryStore();
  service = await createAiTeamService({ store, vectorMemory: new TenantVectorMemory(store), verifyToken: fakeVerify, port: 0 });
  port = await new Promise((r) => service.server.listen(0, '127.0.0.1', () => r(service.server.address().port)));
});
after(() => { service.server.closeAllConnections?.(); service.server.close(); });

function raw(bytes) {
  return new Promise((resolve) => {
    const s = connect(port, '127.0.0.1'); let buf = '';
    s.on('data', (d) => { buf += d.toString('latin1'); });
    s.on('error', () => {});
    s.on('close', () => { const m = /^HTTP\/1\.1 (\d{3})/.exec(buf); resolve({ status: m ? Number(m[1]) : 0 }); });
    s.write(bytes);
    setTimeout(() => s.end(), 300);
  });
}
const post = (body, token) => fetch(`http://127.0.0.1:${port}/mcp`, {
  method: 'POST', body, signal: AbortSignal.timeout(10_000),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
});
async function alive() {
  const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(r.status, 200, 'server stopped answering after a malformed request');
}

test('helpers reject what they cannot use', () => {
  assert.equal(parseRequestUrl({ url: '//' }), null);
  assert.equal(parseRequestUrl({ url: '/mcp' }).pathname, '/mcp');
  for (const t of ['', '{x', 'null', '[]', '"s"', '1', '[null]']) assert.equal(parseJsonRpcBody(t).ok, false, t);
  assert.match(parseJsonRpcBody('{x').body, /-32700/);
  assert.match(parseJsonRpcBody('null').body, /-32600/);
});

test('an unparseable request target or Host gets a response, not a crash', async () => {
  for (const target of ['//', '//[']) {
    const r = await raw(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    assert.ok(r.status === 400 || r.status === 0, `target ${target} answered ${r.status}`);
  }
  for (const host of ['a b', '[', '%']) {
    const r = await raw(`GET /health HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    assert.ok(r.status < 500, `host ${host} answered ${r.status}`);
  }
  await alive();
});

test('oversize bodies and a bad Content-Length are refused', async () => {
  const r = await post('{"x":"' + 'a'.repeat(1024 * 1024) + '"}').catch(() => ({ status: 0 }));
  assert.ok(r.status === 413 || r.status === 0, `oversize answered ${r.status}`);
  const lying = await raw('POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Length: abc\r\nConnection: close\r\n\r\n{}');
  assert.ok(lying.status === 400 || lying.status === 0, `bad content-length answered ${lying.status}`);
  await alive();
});

test('garbage auth and forwarding headers on /mcp are answered without a 5xx', async () => {
  const init = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}';
  const call = '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"team_list","arguments":{}}}';
  for (const [h, v] of [['authorization', 'Bearer a.b.c'], ['authorization', 'Basic ???'], ['authorization', 'Bearer ' + 'a'.repeat(9000)],
    ['x-forwarded-for', 'not-an-ip, , ,'], ['origin', 'null']]) {
    for (const body of [init, call]) {
      const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body, signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [h]: v } });
      await r.text();
      assert.ok(r.status < 500, `${h}: ${v.slice(0, 20)} answered ${r.status}`);
    }
  }
  await alive();
});

test('the request guard answers a thrown request instead of letting it escape', async () => {
  const fakeRes = (headersSent = false) => {
    const res = { headersSent, status: 0, destroyed: false };
    res.writeHead = (s) => { res.status = s; return res; };
    res.end = () => res;
    res.destroy = () => { res.destroyed = true; };
    return res;
  };
  const quiet = console.error; console.error = () => {};
  try {
    const a = fakeRes(); guardRequestHandler(async () => { throw new TypeError('x'); })({}, a);
    const b = fakeRes(); guardRequestHandler(() => { throw new TypeError('y'); })({}, b);
    const c = fakeRes(true); guardRequestHandler(async () => { throw new Error('z'); })({}, c);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(a.status, 500); assert.equal(b.status, 500);
    assert.equal(c.status, 0); assert.equal(c.destroyed, true);
  } finally { console.error = quiet; }
});

test('malformed MCP bodies are rejected with 4xx or a JSON-RPC error, signed in or not', async () => {
  const bodies = ['', '{not json', 'null', '[]', '"str"', '42', '[null]', '[1,"x"]',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":"x"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":123,"arguments":"x"}}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"team_list","arguments":[]}}',
    '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":{}}}',
    '{"jsonrpc":"2.0","id":{},"method":{}}', '\xff\xfe\x00'];
  for (const token of [undefined, 'tenant-a']) {
    for (const body of bodies) {
      const r = await post(body, token);
      const text = await r.text();
      assert.ok(r.status < 500, `${JSON.stringify(body)} answered ${r.status}`);
      if (r.status < 400) assert.match(text, /"error"|"isError":true/, `${JSON.stringify(body)} answered ${r.status} with no error`);
    }
  }
  await alive();
});
