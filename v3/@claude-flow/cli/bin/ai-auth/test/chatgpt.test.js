import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createChatGPT } from '../chatgpt.js';

const browser = globalThis.fetch;
const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture' };
const encode = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');
const request = { model: 'test-model', prompt: 'ping' };
const delta = 'data: {"type":"response.output_text.delta","delta":"hi 🌏"}\r\n\r\n';
const done = 'data: {"type":"response.completed"}\r\n\r\n';

// Real loopback callback, signed local identity, intercepted TLS requests only.
function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ruflo-plan-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = { claims: {}, stream: delta + done, count: 0, refresh: 0, grants: 0 };
  async function onAuthorize(url) {
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, issuer + '/api/accounts/authorize');
    const p = (f.params = Object.fromEntries(u.searchParams));
    const cb = new URL(p.redirect_uri);
    assert.equal(cb.hostname, '127.0.0.1');
    assert.equal(cb.pathname, '/auth/callback');
    cb.searchParams.set('state', p.state);
    cb.searchParams.set('code', 'fixture-code');
    cb.searchParams.set('client_id', 'oaiapp_test');
    if (f.badState) {
      const wrong = new URL(cb);
      wrong.searchParams.set('state', 'other');
      assert.equal((await browser(wrong)).status, 400);
    }
    if (f.callback) f.callback(cb.searchParams);
    await browser(cb);
  }
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    switch (String(url)) {
      case issuer + '/api/accounts/oauth/token': {
        const form = Object.fromEntries(opts.body);
        assert.equal(form.client_id, 'oaiapp_test');
        assert.equal(form.resource, resource);
        if (form.grant_type === 'refresh_token') {
          f.refresh++;
          assert.equal(form.refresh_token, 'refresh-0');
        } else {
          f.grants++;
          assert.equal(form.grant_type, 'authorization_code');
          assert.equal(form.redirect_uri, f.params.redirect_uri);
          assert.equal(form.code, 'fixture-code');
          assert.equal(f.params.code_challenge_method, 'S256');
          assert.equal(
            createHash('sha256').update(form.code_verifier).digest('base64url'),
            f.params.code_challenge,
          );
        }
        const now = Math.floor(Date.now() / 1000);
        const payload = {
          sub: 'subject',
          nonce: f.params.nonce,
          exp: now + 3600,
          iat: now,
          aud: form.client_id,
          iss: issuer,
          ...f.claims,
        };
        const jwt = encode({ alg: 'RS256', kid: 'fixture' }) + '.' + encode(payload);
        const sig = sign('RSA-SHA256', Buffer.from(jwt), privateKey).toString('base64url');
        return Response.json({
          id_token: jwt + '.' + (f.tamper ? 'bad' : sig),
          token_type: 'Bearer',
          scope: f.scope ?? f.params.scope,
          expires_in: f.expires ?? 3600,
          access_token: 'access-' + f.refresh,
          refresh_token: 'refresh-' + (f.replay ? 0 : f.refresh),
        });
      }
      case issuer + '/.well-known/jwks.json':
        return Response.json({ keys: [key], extra: f.extra });
      case issuer + '/.well-known/openid-configuration':
        return Response.json({ issuer, revocation_endpoint: f.revoke ?? issuer + '/revoke' });
      case issuer + '/revoke':
        f.revoked = opts.body.get('token');
        return new Response('');
      case resource + '/models': {
        assert.equal(opts.headers.authorization, 'Bearer access-0');
        return Response.json({
          models: [
            { visibility: 'hide', slug: 'private' },
            { visibility: 'list', slug: 'visible', display_name: 'Visible' },
          ],
        });
      }
      case resource + '/responses': {
        f.count++;
        assert.equal(new Headers(opts.headers).get('authorization'), 'Bearer access-' + f.refresh);
        assert.deepEqual(JSON.parse(opts.body), {
          model: request.model,
          input: [{ role: 'user', content: request.prompt }],
          store: false,
          stream: true,
        });
        const body = Buffer.from(f.stream);
        return new Response(
          new ReadableStream({
            start(c) {
              for (const byte of body) c.enqueue(Uint8Array.of(byte));
              c.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' }, status: f.status ?? 200 },
        );
      }
      default:
        throw Error('Unexpected request');
    }
  });
  const options = { directory, onAuthorize };
  return Object.assign(f, { options, directory, ...createChatGPT(options) });
}

test('plan E2E: PKCE, verified ID, reload, split UTF8 stream, logout, reauthorization', async (t) => {
  const f = setup(t);
  await assert.rejects(f.generate(request), { code: 'CHATGPT_LOGIN_REQUIRED' });
  await f.login();
  const prior = f.params;
  assert.equal(prior.client_id, 'dynamic_agent_client');
  assert.match(prior.ext_agent_host_id, /^urn:uuid:/);
  assert.match(prior.scope, /chatgpt.tokens.use.direct/);
  assert.equal(await createChatGPT(f.options).generate(request), 'hi 🌏');
  await assert.rejects(createChatGPT({ ...f.options, account: 'work' }).generate(request));
  await f.logout();
  assert.equal(f.revoked, 'refresh-0');
  await assert.rejects(f.generate(request));
  await f.login();
  assert.equal(f.params.client_id, 'oaiapp_test');
  assert.equal(f.params.ext_agent_host_id, prior.ext_agent_host_id);
  assert.notEqual(f.params.state, prior.state);
  assert.notEqual(f.params.nonce, prior.nonce);
  f.claims.sub = 'other';
  await assert.rejects(f.login());
});

test('wrong callback state, denial, scope, signature, nonce, issuer, audience and expiry fail closed', async (t) => {
  const f = setup(t);
  for (const cb of [
    (p) => p.set('error', 'access_denied'),
    (p) => p.append('code', 'other'),
    (p) => p.delete('client_id'),
  ]) {
    f.callback = cb;
    await assert.rejects(f.login());
  }
  assert.equal(f.grants, 0);
  f.callback = null;
  f.scope = 'openid resource.invoke';
  await assert.rejects(f.login(), { code: 'CHATGPT_PLAN_REQUIRED' });
  f.scope = null;
  f.tamper = true;
  await assert.rejects(f.login());
  f.tamper = false;
  for (const claims of [{ nonce: 'bad' }, { iss: 'other' }, { aud: 'other' }, { exp: 1 }]) {
    f.claims = claims;
    await assert.rejects(f.login());
  }
  await assert.rejects(f.generate(request));
  assert.equal(f.count, 0);
});

test('no partial success, no retries and no body in errors', async (t) => {
  const f = setup(t);
  await f.login();
  for (const stream of [delta, delta + 'data: {"type":"response.failed"}\n\n' + done, 'data: broken\n\n']) {
    f.stream = stream;
    await assert.rejects(f.generate(request));
  }
  f.status = 429;
  f.stream = 'secret';
  await assert.rejects(
    f.generate(request),
    (e) => e.code === 'CHATGPT_RATE_LIMITED' && !e.message.includes('secret'),
  );
  assert.equal(f.count, 4);
});

test('refresh rotates credentials and logout rejects untrusted revocation origin', async (t) => {
  const f = setup(t);
  f.expires = 2;
  await f.login();
  f.expires = 3600;
  assert.equal(await f.generate(request), 'hi 🌏');
  assert.equal(f.refresh, 1);
  f.revoke = 'https://example.com/never';
  await assert.rejects(f.logout(), { code: 'CHATGPT_REVOKE_UNCONFIRMED' });
  await assert.rejects(f.generate(request));
});

test('credentials stay private and path substitution is rejected', async (t) => {
  const f = setup(t);
  await f.login();
  const path = join(f.directory, 'profile-default.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  chmodSync(path, 0o644);
  await assert.rejects(f.generate(request));
  chmodSync(path, 0o600);
  symlinkSync(path, join(f.directory, 'profile-work.json'));
  await assert.rejects(createChatGPT({ ...f.options, account: 'work' }).generate(request));
  assert.throws(() => createChatGPT({ ...f.options, account: '../bad' }));
  await f.logout();
  assert.doesNotMatch(readFileSync(path, 'utf8'), /access-0|refresh-0|id_token/);
});

test('wrong state cannot consume the callback, user named host cannot replace host ID', async (t) => {
  const f = setup(t);
  f.badState = true;
  const other = createChatGPT({ ...f.options, account: 'host' });
  await other.login();
  const prior = f.params.ext_agent_host_id;
  await f.login();
  assert.equal(f.params.ext_agent_host_id, prior);
  assert.equal(f.params.client_id, 'dynamic_agent_client');
});

test('oversized JWKS cannot install credentials', async (t) => {
  const f = setup(t);
  f.extra = 'x'.repeat(256 * 1024);
  await assert.rejects(f.login());
  await assert.rejects(f.generate(request));
});

test('replayed refresh credentials cannot authorize generation', async (t) => {
  const f = setup(t);
  f.expires = 2;
  await f.login();
  f.replay = true;
  await assert.rejects(f.generate(request));
  assert.equal(f.count, 0);
});

test('public client uses only the selected ChatGPT plan and cancels cleanly', async (t) => {
  const { createAIAuth } = await import('@ruvnet/ai-auth');
  const f = setup(t);
  const controller = new AbortController();
  const aborting = createAIAuth({
    provider: 'chatgpt',
    ...f.options,
    onAuthorize() {
      controller.abort();
    },
  });
  await assert.rejects(aborting.login({ signal: controller.signal }), { code: 'CANCELLED' });
  const client = createAIAuth({ provider: 'chatgpt', ...f.options });
  await client.login();
  assert.deepEqual(await client.generate(request), {
    provider: 'chatgpt',
    billing: 'chatgpt-plan',
    model: request.model,
    text: 'hi 🌏',
  });
  f.status = 429;
  await assert.rejects(client.generate(request), { code: 'CHATGPT_RATE_LIMITED' });
  assert.equal(f.count, 2);
  await client.logout();
});

test('plan model catalog uses the selected grant, preserves order and filters hidden entries', async (t) => {
  const f = setup(t);
  const { createAIAuth } = await import('@ruvnet/ai-auth');
  const client = createAIAuth({ provider: 'chatgpt', ...f.options });
  await assert.rejects(client.models(), { code: 'CHATGPT_LOGIN_REQUIRED' });
  await client.login();
  assert.deepEqual(await client.models(), [{ slug: 'visible', displayName: 'Visible' }]);
  assert.equal(f.count, 0);
});
