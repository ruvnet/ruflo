// https://platform.claude.com/docs/en/manage-claude/oauth-apps/endpoints-and-parameters
import { createHash, randomBytes } from 'node:crypto';

const auth = 'https://auth.claude.com';
const issuer = 'https://identity.anthropic.com/users';
const valid = (value, pattern) => typeof value === 'string' && pattern.test(value);
const bearer = (value) => valid(value, /^[A-Za-z0-9._~+/-]+=*$/);
const customerToken = (token) => bearer(token) && !/^sk-(?:ant-api|ant-admin|proj-)/i.test(token);
const profile = (id) => valid(id, /^uprof_[A-Za-z0-9_-]+$/);
const connection = (id) => valid(id, /^ocon_[A-Za-z0-9_-]+$/);

async function post(fetch, url, body, headers, signal) {
  const error = new Error('Claude request failed');
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    if (response.ok) return await readJson(response);
    if (Number.isInteger(response.status)) error.status = response.status;
    await response.body?.cancel();
  } catch {
    // Never propagate upstream messages, which can contain credentials.
  }
  throw error;
}

/** Use a short lived customer OAuth access token. Never read ambient API keys. */
export function createClaude({ userProfileId, accessToken, expiresAt, fetch = globalThis.fetch }) {
  if (!profile(userProfileId) || !customerToken(accessToken)) throw new Error('Claude credentials required');
  return {
    async generate({ model, prompt, maxTokens, signal }) {
      if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) {
        throw new Error('Claude credentials expired');
      }
      // Bind both profile and payer explicitly, even when using a customer token.
      const result = await post(
        fetch,
        'https://api.anthropic.com/v1/messages',
        {
          model,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: prompt }],
          billing_policy: { type: 'billing_policy', bill_to: 'user_profile' },
        },
        {
          authorization: 'Bearer ' + accessToken,
          'anthropic-version': '2026-10-21',
          'anthropic-beta': 'user-profiles-billing-2026-10-01',
          'anthropic-user-profile-id': userProfileId,
        },
        signal ?? AbortSignal.timeout(60_000),
      );
      if (Array.isArray(result?.content)) {
        const text = result.content
          .filter((b) => b?.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('');
        if (text) return text;
      }
      throw new Error('Invalid Claude message');
    },
  };
}

function oauth({ clientId, getClientAssertion, fetch = globalThis.fetch, signal }) {
  if (!valid(clientId, /^clid_[A-Za-z0-9_-]+$/)) throw new Error('Invalid Claude client ID');
  return async (path, payload) => {
    let jwt;
    try {
      jwt = await getClientAssertion();
    } catch {
      throw new Error('Claude client assertion unavailable');
    }
    if (!bearer(jwt)) throw new Error('Invalid Claude client assertion');
    const timeout = AbortSignal.timeout(10_000);
    return post(
      fetch,
      auth + '/v1/oauth/' + path,
      {
        client_id: clientId,
        client_assertion: jwt,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        ...payload,
      },
      {},
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
  };
}

/**
 * Backend only. Keep the returned transaction in the authenticated customer's
 * session. Redirect to approvalUrl and call finish once on the same session.
 * Preprovision the profile and derive it from the tenant, never the callback.
 */
export async function beginClaudeLink(options) {
  const { userProfileId, clientId, redirectUri } = options;
  const call = oauth(options);
  const offline = options.offlineAccess === true;
  if (
    !profile(userProfileId) ||
    typeof redirectUri !== 'string' ||
    redirectUri.length > 2048 ||
    /[?#]/.test(redirectUri) ||
    !URL.canParse(redirectUri)
  )
    throw new Error('Invalid Claude link');
  const target = new URL(redirectUri);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (
    target.username ||
    target.password ||
    !(target.protocol === 'https:' || (local && target.protocol === 'http:'))
  ) {
    throw new Error('Invalid Claude redirect');
  }
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(64).toString('base64url');
  const start = Date.now();
  const par = await call('par', {
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: offline ? 'billing:attribution offline_access' : 'billing:attribution',
    connection_type: 'organization_shared',
    connection_auth_target: 'platform',
    user_profile_id: userProfileId,
    state,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  if (
    !valid(par?.request_uri, /^\S+$/) ||
    !Number.isInteger(par.expires_in) ||
    par.expires_in < 1 ||
    par.expires_in > 600
  )
    throw new Error('Invalid Claude authorization');
  const query = new URLSearchParams({ client_id: clientId, request_uri: par.request_uri });
  let used = false;
  return {
    approvalUrl: auth + '/oauth/authorize?' + query,
    async finish(callbackUrl) {
      if (
        used ||
        Date.now() >= start + par.expires_in * 1000 ||
        typeof callbackUrl !== 'string' ||
        !URL.canParse(callbackUrl)
      ) {
        throw new Error('Invalid or expired Claude transaction');
      }
      used = true;
      const url = new URL(callbackUrl);
      const params = url.searchParams;
      if (
        url.origin !== target.origin ||
        url.pathname !== target.pathname ||
        url.hash ||
        url.username ||
        url.password ||
        params.has('error') ||
        ['state', 'iss', 'code'].some((key) => params.getAll(key).length !== 1) ||
        params.get('state') !== state ||
        params.get('iss') !== issuer ||
        !params.get('code')
      ) {
        throw new Error('Invalid Claude callback');
      }
      const requested = Date.now();
      const token = await call('token', {
        grant_type: 'authorization_code',
        code: params.get('code'),
        code_verifier: verifier,
        redirect_uri: redirectUri,
      });
      return credentials(token, requested, userProfileId, token?.connection_id, offline);
    },
  };
}

function credentials(token, requested, userProfileId, connectionId, offline) {
  if (
    !customerToken(token?.access_token) ||
    token.token_type !== 'Bearer' ||
    token.scope !== 'workspace:inference' ||
    !connection(connectionId) ||
    !Number.isInteger(token.expires_in) ||
    token.expires_in < 1 ||
    token.expires_in > 3600
  ) {
    throw new Error('Invalid Claude grant');
  }
  const result = {
    userProfileId,
    accessToken: token.access_token,
    connectionId,
    expiresAt: requested + token.expires_in * 1000,
  };
  if (!offline) return result;
  const lifetime = token.refresh_token_expires_in;
  if (!bearer(token.refresh_token) || !Number.isInteger(lifetime) || lifetime < 1 || lifetime > 366 * 86400)
    throw new Error('Invalid Claude refresh grant');
  return { ...result, refreshToken: token.refresh_token, refreshExpiresAt: requested + lifetime * 1000 };
}

/**
 * Backend only. The caller must lock the customer record across read, refresh
 * and atomic persistence. Disable proxy retries. Replaying an old refresh token
 * can revoke the entire connection. Never use new credentials before saving.
 */
export async function refreshClaudeLink(options) {
  const { connectionId, userProfileId, refreshToken } = options;
  if (!connection(connectionId) || !profile(userProfileId) || !bearer(refreshToken)) {
    throw new Error('Invalid Claude refresh credentials');
  }
  const requested = Date.now();
  const token = await oauth(options)('token', {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  if (
    token?.refresh_token === refreshToken ||
    (token?.connection_id !== undefined && token.connection_id !== connectionId)
  ) {
    throw new Error('Invalid Claude rotation');
  }
  return credentials(token, requested, userProfileId, connectionId, true);
}

/** Only revoke the connection associated with the authenticated tenant. */
export async function revokeClaudeLink(options) {
  const { connectionId } = options;
  if (!connection(connectionId)) throw new Error('Invalid Claude connection');
  const result = await oauth(options)('revoke', { connection_id: connectionId });
  if (
    !Array.isArray(result?.revoked_connection_ids) ||
    !result.revoked_connection_ids.includes(connectionId)
  ) {
    throw new Error('Claude revocation unconfirmed');
  }
}

async function readJson(response) {
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 2 * 1024 * 1024) throw new Error('Claude response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
