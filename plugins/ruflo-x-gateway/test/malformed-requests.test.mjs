// Malformed requests must be refused with a 4xx (or a JSON-RPC error) and must never stop the
// process. The HTTP handler is async and the WebSocket upgrade handler is a plain listener, so an
// exception that escapes either one is an unhandled rejection / uncaught exception, which ends a
// Node process. This file records every escaped error and fails the test that caused it.
//
// In-process only: 127.0.0.1, port 0, a dead local relay, a temp key and an in-memory
// registration store. Nothing here reaches a deployed service or uses a real credential.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../src/server.mjs';
import { createRegistration } from '../src/registration.mjs';
import { guardRequestHandler, parseJsonRpcBody, parseRequestUrl } from '../src/security.mjs';

const escaped = [];
const onEscape = (e) => escaped.push(e);
process.on('uncaughtException', onEscape);
process.on('unhandledRejection', onEscape);
afterEach(() => { assert.deepEqual(escaped.splice(0).map(String), [], 'an error escaped the request handler'); });

let gw, port, dir;
before(async () => {
  // Token checks must never reach the real issuer: point it at a closed local port.
  process.env.RUFLO_OAUTH_ISSUER = 'http://127.0.0.1:1';
  process.env.RUFLO_OAUTH_JWKS_URI = 'http://127.0.0.1:1/jwks.json';
  dir = mkdtempSync(join(tmpdir(), 'x-gw-malformed-'));
  const registration = createRegistration({ enabled: true, publicUrl: 'http://127.0.0.1', ipSalt: 'test-only-salt-'.repeat(3),
    store: { reserve: async () => ({ existing: false }), complete: async () => {} }, admit: async () => {} });
  gw = createGateway({ relay: 'ws://127.0.0.1:1', keyFile: join(dir, 'gateway.key'), port: 0, registration });
  port = await new Promise((r) => gw.server.listen(0, '127.0.0.1', () => r(gw.server.address().port)));
});
after(() => { gw.server.closeAllConnections?.(); gw.server.close(); rmSync(dir, { recursive: true, force: true }); });

/** Send raw bytes and return the status code (0 if the socket closed without a response). */
function raw(bytes) {
  return new Promise((resolve) => {
    const s = connect(port, '127.0.0.1'); let buf = '';
    s.on('data', (d) => { buf += d.toString('latin1'); });
    s.on('error', () => {});
    s.on('close', () => { const m = /^HTTP\/1\.1 (\d{3})/.exec(buf); resolve({ status: m ? Number(m[1]) : 0, text: buf }); });
    s.write(bytes);
    setTimeout(() => s.end(), 300);
  });
}
const post = (path, body, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
  method: 'POST', body, signal: AbortSignal.timeout(10_000),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
});
async function alive() {
  const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(r.status, 200, 'server stopped answering after a malformed request');
}

test('parseRequestUrl and parseJsonRpcBody reject what they cannot use', () => {
  assert.equal(parseRequestUrl({ url: '//' }), null);
  assert.equal(parseRequestUrl({ url: '/mcp', headers: { host: 'a b' } }).pathname, '/mcp');
  for (const t of ['', '{x', 'null', '[]', '"s"', '1', '[null]', '[{}, 2]']) assert.equal(parseJsonRpcBody(t).ok, false, t);
  assert.match(parseJsonRpcBody('{x').body, /-32700/);
  assert.match(parseJsonRpcBody('null').body, /-32600/);
  assert.equal(parseJsonRpcBody('{"jsonrpc":"2.0"}').ok, true);
  assert.equal(parseJsonRpcBody('[{"jsonrpc":"2.0"}]').ok, true);
});

test('a request target that is not a valid URL path gets 400, not a crash', async () => {
  for (const target of ['//', '//[', '//a%20b']) {
    const r = await raw(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    assert.ok(r.status === 400 || r.status === 0, `target ${target} answered ${r.status}`);
  }
  await alive();
});

test('a malformed Host header does not crash the server', async () => {
  for (const host of ['a b', '[', 'x:99999999', '%']) {
    const r = await raw(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    assert.ok(r.status === 400 || r.status === 0 || r.status === 200, `host ${host} answered ${r.status}`);
  }
  await alive();
});

test('a WebSocket upgrade on an unparseable path is refused, not a crash', async () => {
  const r = await raw('GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
    + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
  assert.ok(r.status >= 400 || r.status === 0, `upgrade answered ${r.status}`);
  await alive();
});

// Runs before the body sweep: the MCP paths share a 60/min per-IP limiter.
test('an oversize body or a bad Content-Length is refused and the server stays up', async () => {
  const big = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"' + 'a'.repeat(2 * 1024 * 1024) + '"}}';
  const r = await post('/mcp', big).catch(() => ({ status: 0 }));
  assert.ok(r.status === 413 || r.status === 0, `oversize body answered ${r.status}`);
  const lying = await raw('POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: abc\r\nConnection: close\r\n\r\n{}');
  assert.ok(lying.status === 400 || lying.status === 0, `bad content-length answered ${lying.status}`);
  await alive();
});

test('malformed MCP bodies are rejected with 4xx or a JSON-RPC error', async () => {
  const bodies = ['', '{not json', 'null', '[]', '"str"', '42', 'true', '[null]', '[1,"x"]',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":"x"}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":123,"arguments":"x"}}',
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"channel_sync","arguments":[]}}',
    '{"jsonrpc":"2.0","id":{},"method":{}}', '\xff\xfe\x00'];
  // /claude/mcp shares the /chatgpt/mcp code path; three paths keep this under the limiter.
  for (const path of ['/mcp', '/chatgpt/mcp', '/']) {
    for (const body of bodies) {
      const r = await post(path, body);
      const text = await r.text();
      assert.ok(r.status < 500, `${path} ${JSON.stringify(body)} answered ${r.status}`);
      if (r.status < 400) assert.match(text, /"error"/, `${path} ${JSON.stringify(body)} answered ${r.status} with no error`);
    }
  }
  await alive();
});

test('non-POST methods on /mcp still reach the transport instead of a body parse error', async () => {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'DELETE', signal: AbortSignal.timeout(5_000) });
  await r.text();
  assert.notEqual(r.status, 400, 'DELETE /mcp was rejected as a malformed body');
  assert.ok(r.status < 500, `DELETE /mcp answered ${r.status}`);
});

test('garbage auth, forwarding and protocol headers on /mcp are answered without a 5xx', async () => {
  const init = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}';
  for (const [h, v] of [['authorization', 'Bearer x'], ['authorization', 'Bearer a.b.c'], ['authorization', 'Basic ???'],
    ['authorization', 'Bearer ' + 'a'.repeat(9000)], ['x-forwarded-for', 'not-an-ip, , ,'], ['mcp-protocol-version', '9999-99-99']]) {
    const r = await post('/chatgpt/mcp', init, { [h]: v });
    await r.text();
    assert.ok(r.status < 500, `${h}: ${v.slice(0, 20)} answered ${r.status}`);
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

test('the registration endpoint survives malformed bodies and auth headers', async () => {
  const b64 = (s) => 'Nostr ' + Buffer.from(s).toString('base64');
  for (const [body, authz] of [['{not json', 'Nostr !!!'], ['{}', b64('null')], ['{}', b64('[]')], ['{}', b64('"s"')],
    ['{}', b64('{"kind":27235,"content":"","created_at":1,"tags":"x"}')], ['{}', 'Bearer x'], ['{}', b64('{')]]) {
    const r = await post('/api/registration', body, { authorization: authz });
    assert.ok(r.status >= 400 && r.status < 500, `registration ${body} ${authz} answered ${r.status}`);
  }
  await alive();
});
