// A client that re-authorizes from a challenge asks for exactly the scopes the challenge names.
// Naming one scope makes it trade its token for a narrower one and lose the others, so every
// challenge names the whole team family, and both metadata paths name the /mcp resource the
// server's audience is bound to.
//
// In-process only: 127.0.0.1, port 0, an in-memory store and a fake token verifier.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createAiTeamService } from '../src/server.mjs';
import { InMemoryStore } from '../src/store.mjs';
import { TenantVectorMemory } from '../src/vector-memory.mjs';

const fakeVerify = async (token, _jwks, options) => ({ payload: { iss: 'https://auth.cognitum.one', aud: options.audience,
  sub: 'u', tenant_id: 't', scope: String(token).split(':')[1].replaceAll(',', ' ') } });

let service, port;
before(async () => {
  const store = new InMemoryStore();
  service = await createAiTeamService({ store, vectorMemory: new TenantVectorMemory(store), verifyToken: fakeVerify, port: 0 });
  port = await new Promise((r) => service.server.listen(0, '127.0.0.1', () => r(service.server.address().port)));
});
after(() => { service.server.closeAllConnections?.(); service.server.close(); });

const ALL = ['team:read', 'team:run', 'team:write'];
const scopesIn = (header) => (/scope="([^"]*)"/.exec(header || '') || [, ''])[1].split(' ').filter(Boolean).sort();
const call = (name, token) => fetch(`http://127.0.0.1:${port}/mcp`, {
  method: 'POST', signal: AbortSignal.timeout(10_000),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
});

test('the 401 challenge names every team scope', async () => {
  const r = await call('team_list');
  assert.equal(r.status, 401);
  assert.deepEqual(scopesIn(r.headers.get('www-authenticate')), ALL);
});

test('the 403 step-up challenge names every team scope, not only the missing one', async () => {
  const r = await call('run_create', 'tok:team:write');
  assert.equal(r.status, 403);
  const header = r.headers.get('www-authenticate');
  assert.match(header, /insufficient_scope/);
  assert.deepEqual(scopesIn(header), ALL);
});

test('both protected-resource metadata paths name the /mcp resource', async () => {
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const body = await (await fetch(`http://127.0.0.1:${port}${path}`)).json();
    assert.match(body.resource, /\/mcp$/, path);
  }
});
