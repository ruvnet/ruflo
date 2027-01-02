// Public client flow: https://developers.openai.com/siwc/token-sharing-open-source
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { once } from 'node:events';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const dynamic = 'dynamic_agent_client';
const scopes = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const random = () => randomBytes(32).toString('base64url');
const bounded = (signal, ms) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

function check(ok, reason = 'Invalid ChatGPT authorization', code = 'CHATGPT_INVALID_RESPONSE') {
  if (!ok) throw Object.assign(new Error(reason), { code });
}

// Never read credentials from a project file, browser session, API key, or another CLI.
function read(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    check(
      s.isFile() && s.nlink === 1 && s.uid === process.getuid() && !(s.mode & 0o077) && s.size < 256 * 1024,
      'Unsafe ChatGPT credential file',
    );
    return JSON.parse(readFileSync(fd, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error('Cannot read protected ChatGPT credentials');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function save(path, value) {
  const temp = path + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

async function fetchJSON(url, signal, body, headers) {
  const r = await fetch(url, { signal, redirect: 'error', method: body ? 'POST' : 'GET', body, headers });
  if (!r.ok) await r.body?.cancel();
  check(
    r.ok,
    'ChatGPT authorization request failed',
    r.status === 400 || r.status === 401 ? 'CHATGPT_LOGIN_REQUIRED' : 'CHATGPT_INVALID_RESPONSE',
  );
  let text = '',
    bytes = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of r.body) {
    bytes += chunk.byteLength;
    check(bytes <= 256 * 1024, 'ChatGPT authorization response too large');
    text += decoder.decode(chunk, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode());
  } catch {
    throw new Error('Invalid ChatGPT response');
  }
}

// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
async function authorize(onAuthorize, client, host, signal) {
  check(typeof onAuthorize === 'function', 'Interactive ChatGPT sign in required');
  const state = random(),
    nonce = random(),
    verifier = random();
  signal.throwIfAborted();
  const server = createServer({ headersTimeout: 10000, requestTimeout: 10000 });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const address = '127.0.0.1:' + server.address().port;
    const redirect = 'http://' + address + '/auth/callback';
    const params = new URLSearchParams({
      client_id: client ?? dynamic,
      ...(!client && { agent_name_hint: 'Ruflo' }),
      ext_agent_host_id: host,
      response_type: 'code',
      redirect_uri: redirect,
      scope: scopes,
      resource,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    const callback = new Promise((resolve, reject) => {
      const abort = () => reject(new Error('ChatGPT sign in cancelled'));
      signal.addEventListener('abort', abort, { once: true });
      server.once('close', () => signal.removeEventListener('abort', abort));
      server.on('request', (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Connection', 'close');
        if (req.method !== 'GET' || req.headers.host !== address || !req.url.startsWith('/auth/callback?')) {
          res.writeHead(404).end();
          return;
        }
        const p = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1));
        if (p.getAll('state').length !== 1 || p.get('state') !== state) {
          res.writeHead(400).end();
          return;
        }
        res.end('Return to Ruflo to check authorization.');
        resolve(p);
      });
    });
    const [p] = await Promise.all([callback, onAuthorize(issuer + '/api/accounts/authorize?' + params)]);
    const id = p.get('client_id') ?? client;
    check(!p.has('error'));
    check(p.getAll('client_id').length <= 1 && id && id !== dynamic && (!client || client === id));
    check(p.getAll('code').length === 1 && p.get('code'));
    return {
      id,
      nonce,
      grant: {
        grant_type: 'authorization_code',
        code: p.get('code'),
        code_verifier: verifier,
        redirect_uri: redirect,
      },
    };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

// Pinned issuer and key endpoint: https://developers.openai.com/siwc/website
async function verifyIdentity(jwt, id, nonce, signal) {
  check(typeof jwt === 'string' && jwt.length <= 65536 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt));
  const [header, body, signature] = jwt.split('.');
  const parse = (s) => {
    try {
      return JSON.parse(Buffer.from(s, 'base64url').toString());
    } catch {
      throw new Error('Invalid ChatGPT ID token');
    }
  };
  const h = parse(header);
  check(h.alg === 'RS256' && typeof h.kid === 'string' && h.kid && !h.crit);
  const { keys } = await fetchJSON(issuer + '/.well-known/jwks.json', signal);
  const matches = keys.filter(
    (k) => k.kid === h.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256'),
  );
  check(matches.length === 1);
  const key = createPublicKey({ key: matches[0], format: 'jwk' });
  check(verify('RSA-SHA256', Buffer.from(header + '.' + body), key, Buffer.from(signature, 'base64url')));
  const c = parse(body);
  const now = Math.floor(Date.now() / 1000);
  check(
    c.iss === issuer &&
      (c.aud === id ||
        (Array.isArray(c.aud) && c.aud.includes(id) && (c.aud.length === 1 || c.azp === id))) &&
      (!c.azp || c.azp === id),
  );
  check(Number.isSafeInteger(c.exp) && c.exp > now && Number.isSafeInteger(c.iat) && c.iat <= now + 5);
  check(c.nbf === undefined || (Number.isSafeInteger(c.nbf) && c.nbf <= now + 5));
  check(typeof c.sub === 'string' && c.sub && (!nonce || c.nonce === nonce));
  return c.sub;
}

function plan(record) {
  check(
    typeof record?.scope === 'string' &&
      record.scope.split(' ').includes('chatgpt.tokens.use.direct') &&
      record.scope.split(' ').includes('resource.invoke'),
    'ChatGPT plan permission required',
    'CHATGPT_PLAN_REQUIRED',
  );
  check(
    typeof record.access_token === 'string' &&
      /^[\x21-\x7e]+$/.test(record.access_token) &&
      !record.access_token.startsWith('sk-'),
  );
}

async function exchange(path, prior, { id, nonce, grant }, signal) {
  const token = await fetchJSON(
    issuer + '/api/accounts/oauth/token',
    signal,
    new URLSearchParams({ ...grant, resource, client_id: id }),
  );
  // Require explicit grants even on refresh. See
  // https://developers.openai.com/siwc/token-sharing-open-source/token-reference
  plan(token);
  check(
    token.token_type?.toLowerCase() === 'bearer' &&
      typeof token.refresh_token === 'string' &&
      token.refresh_token &&
      Number.isSafeInteger(token.expires_in) &&
      token.expires_in > 0,
  );
  if (grant.grant_type === 'refresh_token') {
    check(token.refresh_token !== prior.refresh_token, 'Expected a rotated ChatGPT credential');
  }
  const subject =
    nonce || token.id_token ? await verifyIdentity(token.id_token, id, nonce, signal) : prior.subject;
  check(!prior || prior.subject === subject);
  signal.throwIfAborted();
  const record = {
    id,
    subject,
    scope: token.scope,
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    expires: Date.now() + token.expires_in * 1000,
  };
  save(path, record);
  return record;
}

async function streamText(response) {
  if (!response.ok) {
    await response.body?.cancel();
    const code = { 401: 'CHATGPT_LOGIN_REQUIRED', 403: 'CHATGPT_PLAN_REQUIRED', 429: 'CHATGPT_RATE_LIMITED' };
    check(false, 'ChatGPT request failed: HTTP ' + response.status, code[response.status]);
  }
  check(response.headers.get('content-type')?.startsWith('text/event-stream'), 'Expected ChatGPT stream');
  let output = '',
    pending = '',
    bytes = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    check(bytes <= 8 * 1024 * 1024, 'ChatGPT response too large');
    pending += decoder.decode(chunk, { stream: true });
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop();
    for (const frame of frames) {
      const data = frame
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5))
        .join('\n');
      if (!data) continue;
      let e;
      try {
        e = JSON.parse(data);
      } catch {
        throw new Error('Invalid ChatGPT stream');
      }
      if (e.type === 'response.output_text.delta' && typeof e.delta === 'string') output += e.delta;
      if (e.type === 'response.completed' && output) return output;
      if (['error', 'response.failed', 'response.incomplete'].includes(e.type))
        throw new Error('ChatGPT response failed');
    }
  }
  throw new Error('Incomplete ChatGPT stream');
}

export function createChatGPT({
  directory = join(homedir(), '.ruflo-ai-auth'),
  onAuthorize,
  account = 'default',
} = {}) {
  check(typeof account === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(account) && isAbsolute(directory));
  const path = join(directory, 'profile-' + account + '.json');
  // Serialize registration and rotating grants across CLI processes. Fail closed on a stale lock.
  async function locked(fn) {
    check(typeof process.getuid === 'function', 'POSIX required', 'CHATGPT_STORAGE');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const s = lstatSync(directory);
    check(s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o077), 'Unsafe ChatGPT directory');
    const lock = join(directory, 'chatgpt.lock');
    try {
      writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
    } catch {
      check(false, 'ChatGPT credentials busy or locked', 'CHATGPT_LOCKED');
    }
    try {
      return await fn(read(path));
    } finally {
      rmSync(lock, { force: true });
    }
  }
  async function accessToken(deadline) {
    return locked(async (prior) => {
      check(prior?.refresh_token, 'Sign in with ChatGPT first', 'CHATGPT_LOGIN_REQUIRED');
      plan(prior);
      if (prior.expires > Date.now() + 30000) return prior.access_token;
      const fresh = await exchange(
        path,
        prior,
        {
          id: prior.id,
          grant: {
            grant_type: 'refresh_token',
            refresh_token: prior.refresh_token,
          },
        },
        deadline,
      );
      return fresh.access_token;
    });
  }
  return {
    async models({ signal } = {}) {
      const deadline = bounded(signal, 15000);
      const token = await accessToken(deadline);
      const result = await fetchJSON(resource + '/models', deadline, undefined, {
        authorization: 'Bearer ' + token,
      });
      check(Array.isArray(result?.models));
      return result.models
        .filter(
          (m) => m?.visibility === 'list' && typeof m.slug === 'string' && typeof m.display_name === 'string',
        )
        .map((m) => ({ slug: m.slug, displayName: m.display_name }));
    },
    async login({ signal } = {}) {
      const deadline = bounded(signal, 180000);
      await locked(async (prior) => {
        const file = join(directory, 'chatgpt-host.json');
        let host = read(file);
        if (!host) {
          host = 'urn:uuid:' + randomUUID();
          save(file, host);
        }
        check(typeof host === 'string' && /^urn:uuid:[a-f0-9-]{36}$/.test(host));
        const auth = await authorize(onAuthorize, prior?.id, host, deadline);
        await exchange(path, prior, auth, deadline);
      });
    },
    // https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions
    async logout({ signal } = {}) {
      await locked(async (prior) => {
        if (!prior?.refresh_token) return;
        const deadline = bounded(signal, 10000);
        try {
          const config = await fetchJSON(issuer + '/.well-known/openid-configuration', deadline);
          const url = new URL(config.revocation_endpoint);
          check(config.issuer === issuer && url.origin === issuer);
          const body = new URLSearchParams({
            token: prior.refresh_token,
            token_type_hint: 'refresh_token',
            client_id: prior.id,
          });
          const r = await fetch(url, { method: 'POST', body, signal: deadline, redirect: 'error' });
          check(r.status === 200);
        } catch {
          check(
            false,
            'Remote revocation unconfirmed. Disconnect Ruflo in ChatGPT settings.',
            'CHATGPT_REVOKE_UNCONFIRMED',
          );
        } finally {
          save(path, { id: prior.id, subject: prior.subject });
        }
      });
    },
    // https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
    async generate({ model, prompt, signal, maxTokens }) {
      check(maxTokens === undefined, 'ChatGPT plans do not support maxTokens');
      const deadline = bounded(signal, 120000);
      const token = await accessToken(deadline);
      const response = await fetch(resource + '/responses', {
        method: 'POST',
        redirect: 'error',
        signal: deadline,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          input: [{ role: 'user', content: prompt }],
          store: false,
          stream: true,
        }),
      });
      return streamText(response);
    },
  };
}
