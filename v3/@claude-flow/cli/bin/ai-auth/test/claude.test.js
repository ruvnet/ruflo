import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { beginClaudeLink, createClaude, refreshClaudeLink, revokeClaudeLink } from '../claude.js';

const userProfileId = 'uprof_Customer1';
const accessToken = randomUUID();
const connectionId = 'ocon_Test';
const input = { model: 'claude-opus-5-6', prompt: 'hello', maxTokens: 32 };
const redirectUri = 'https://app.example.org/claude';
const issuer = 'https://identity.anthropic.com/users';

function harness(token = {}) {
  const calls = [];
  let assertions = 0;
  const options = {
    clientId: 'clid_Test',
    userProfileId,
    redirectUri,
    getClientAssertion: async () => 'assertion.' + ++assertions,
    async fetch(url, init) {
      const body = JSON.parse(init.body);
      calls.push({ url, ...init, body });
      if (url.endsWith('/par'))
        return Response.json({ request_uri: 'urn:test', expires_in: 600 }, { status: 201 });
      if (url.endsWith('/token'))
        return Response.json({
          token_type: 'Bearer',
          scope: 'workspace:inference',
          connection_id: connectionId,
          access_token: accessToken,
          expires_in: 3600,
          ...token,
        });
      if (url.endsWith('/revoke')) return Response.json({ revoked_connection_ids: [connectionId] });
      return Response.json({ content: [{ type: 'text', text: 'ok' }] });
    },
  };
  const callback = (fields = {}) =>
    redirectUri +
    '?' +
    new URLSearchParams({
      code: 'approval',
      state: calls[0].body.state,
      iss: issuer,
      ...fields,
    });
  return { calls, options, callback };
}

test('Claude links a preprovisioned customer via PAR and PKCE and bills only that profile', async () => {
  const { options, calls, callback } = harness();
  const link = await beginClaudeLink(options);
  const par = calls[0].body;
  assert.equal(calls[0].url, 'https://auth.claude.com/v1/oauth/par');
  assert.equal(par.scope, 'billing:attribution');
  assert.equal(par.connection_type, 'organization_shared');
  assert.equal(par.connection_auth_target, 'platform');
  assert.equal(par.user_profile_id, userProfileId);
  assert.equal(par.code_challenge_method, 'S256');
  assert.equal(
    link.approvalUrl,
    'https://auth.claude.com/oauth/authorize?client_id=clid_Test&request_uri=urn%3Atest',
  );
  const credentials = await link.finish(callback());
  assert.equal(credentials.connectionId, connectionId);
  assert.ok(credentials.expiresAt > Date.now());
  assert.equal(calls[1].url, 'https://auth.claude.com/v1/oauth/token');
  assert.equal(calls[1].body.code, 'approval');
  assert.equal(calls[1].body.redirect_uri, redirectUri);
  assert.notEqual(calls[1].body.client_assertion, par.client_assertion);
  assert.equal(
    createHash('sha256').update(calls[1].body.code_verifier).digest('base64url'),
    par.code_challenge,
  );
  await assert.rejects(link.finish(callback()));
  const client = createClaude({ ...credentials, fetch: options.fetch });
  assert.equal(
    await client.generate({ ...input, billing_policy: { bill_to: 'self' }, userProfileId: 'uprof_Other' }),
    'ok',
  );
  assert.equal(calls[2].url, 'https://api.anthropic.com/v1/messages');
  const headers = new Headers(calls[2].headers);
  assert.equal(headers.get('authorization'), 'Bearer ' + accessToken);
  assert.equal(headers.get('x-api-key'), null);
  assert.equal(headers.get('anthropic-user-profile-id'), userProfileId);
  assert.equal(headers.get('anthropic-beta'), 'user-profiles-billing-2026-10-01');
  assert.equal(headers.get('anthropic-version'), '2026-10-21');
  assert.deepEqual(calls[2].body, {
    model: input.model,
    max_tokens: 32,
    messages: [{ role: 'user', content: 'hello' }],
    billing_policy: { type: 'billing_policy', bill_to: 'user_profile' },
  });
  await revokeClaudeLink({ ...options, connectionId });
  assert.equal(calls[3].url, 'https://auth.claude.com/v1/oauth/revoke');
  assert.equal(calls[3].body.connection_id, connectionId);
  assert.equal(calls[3].body.user_profile_id, undefined);
  assert.ok(calls.every((c) => c.redirect === 'error' && c.method === 'POST'));
});

test('Claude refuses mixed, denied or invalid callbacks before exchanging', async () => {
  for (const change of [
    (f) => f({ state: 'wrong' }),
    (f) => f({ iss: 'wrong' }),
    (f) => f({ error: 'denied' }),
    (f) => f() + '&code=another',
    (f) => f().replace('app.example.org', 'other.example.org'),
    (f) => f({ code: '' }),
    (f) => f() + '#fragment',
  ]) {
    const { options, calls, callback } = harness();
    const link = await beginClaudeLink(options);
    await assert.rejects(link.finish(change(callback)));
    assert.equal(calls.length, 1);
  }
});

test('Claude refuses invalid grants and scope escalation', async () => {
  for (const field of [
    { scope: 'org:admin' },
    { expires_in: 0 },
    { connection_id: '' },
    { access_token: null },
  ]) {
    const { options, callback } = harness(field);
    const link = await beginClaudeLink(options);
    await assert.rejects(link.finish(callback()));
  }
});

test('Claude requires explicit valid token and profile, and rejects expired credentials before sending', async () => {
  const { options, calls } = harness();
  for (const field of [
    { userProfileId: '' },
    { accessToken: null },
    { accessToken: 'token\n' },
    { expiresAt: Date.now() - 1 },
  ]) {
    await assert.rejects(async () => createClaude({ ...options, accessToken, ...field }).generate(input));
  }
  assert.equal(calls.length, 0);
});

test('Claude never retries or leaks provider errors on refusal', async () => {
  for (const status of [302, 401, 403, 429, 500]) {
    let attempts = 0;
    const client = createClaude({
      accessToken,
      userProfileId,
      fetch: async () => {
        attempts++;
        return new Response(accessToken, { status });
      },
    });
    await assert.rejects(
      client.generate(input),
      (error) => error.status === status && !String(error).includes(accessToken),
    );
    assert.equal(attempts, 1);
  }
});

test('Claude rejects unsafe redirects before sending any assertions', async () => {
  const { options, calls } = harness();
  for (const redirectUri of [
    'http://platform.example.org/callback',
    'https://user:secret@app.example.org',
    'https://app.example.org/#fragment',
    'https://app.example.org/?state=unknown',
  ]) {
    await assert.rejects(beginClaudeLink({ ...options, redirectUri }));
  }
  assert.equal(calls.length, 0);
});

test('Claude limits decoded response bytes and rejects malformed messages', async () => {
  for (const response of [
    Response.json({ content: [{ type: 'text', text: 'a'.repeat(2 ** 21) }] }),
    Response.json({ content: [{ type: 'tool_use', input: 'no' }] }),
    new Response('invalid JSON'),
  ]) {
    const client = createClaude({ accessToken, userProfileId, fetch: async () => response });
    await assert.rejects(client.generate(input));
  }
});

test('Claude rejects unconfirmed unlink and client assertion failures', async () => {
  const { options, calls } = harness();
  await assert.rejects(revokeClaudeLink({ ...options, connectionId: 'ocon_Different' }));
  await assert.rejects(
    beginClaudeLink({
      ...options,
      getClientAssertion: async () => {
        throw new Error('sensitive');
      },
    }),
    (error) => !String(error).includes('sensitive'),
  );
  assert.equal(calls.length, 1);
});

test('Claude requests offline access only by opt in and rotates without scope or retries', async () => {
  const grant = { refresh_token: 'old.refresh', refresh_token_expires_in: 7200 };
  const { options, calls, callback } = harness(grant);
  const link = await beginClaudeLink({ ...options, offlineAccess: true });
  assert.equal(calls[0].body.scope, 'billing:attribution offline_access');
  const credentials = await link.finish(callback());
  assert.equal(credentials.refreshToken, 'old.refresh');
  assert.ok(credentials.refreshExpiresAt > credentials.expiresAt);
  grant.refresh_token = 'new.refresh';
  grant.connection_id = undefined;
  const rotated = await refreshClaudeLink({ ...options, ...credentials });
  assert.equal(rotated.connectionId, credentials.connectionId);
  assert.equal(rotated.refreshToken, 'new.refresh');
  assert.equal(calls[2].body.grant_type, 'refresh_token');
  assert.equal(calls[2].body.refresh_token, 'old.refresh');
  assert.ok(!('scope' in calls[2].body));
  assert.equal(calls.length, 3);
});

test('Claude stops on refresh failure without retry or leaking rotated credentials', async () => {
  let count = 0;
  const { options } = harness();
  await assert.rejects(
    refreshClaudeLink({
      ...options,
      connectionId,
      refreshToken: 'test.secret',
      fetch: async () => {
        count++;
        throw new Error('test.secret');
      },
    }),
    (error) => !String(error).includes('test.secret'),
  );
  assert.equal(count, 1);
  await assert.rejects(refreshClaudeLink({ ...options, connectionId, refreshToken: 'old.refresh' }));
});

test('public client binds a linked grant and rejects ordinary API keys', async (t) => {
  const { createAIAuth } = await import('@ruvnet/ai-auth');
  const { options, callback, calls } = harness();
  t.mock.method(globalThis, 'fetch', options.fetch);
  const link = await beginClaudeLink(options);
  const grant = await link.finish(callback());
  const config = {
    provider: 'claude',
    userProfileId: grant.userProfileId,
    accessToken: grant.accessToken,
    expiresAt: grant.expiresAt,
  };
  const rejectedFixture = 'sk-ant-api03-' + randomUUID();
  assert.throws(() => createAIAuth({ ...config, accessToken: rejectedFixture }), {
    code: 'INVALID_CONFIG',
  });
  const client = createAIAuth(config);
  assert.deepEqual(await client.generate(input), {
    provider: 'claude',
    billing: 'claude-linked',
    model: input.model,
    text: 'ok',
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.billing_policy.bill_to, 'user_profile');
  await assert.rejects(client.generate({ ...input, userProfileId: 'uprof_2' }), { code: 'INVALID_REQUEST' });
  assert.equal(calls.length, 3);
});
