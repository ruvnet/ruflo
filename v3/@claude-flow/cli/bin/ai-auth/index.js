import { createLocal } from './local.js';
import { createChatGPT } from './chatgpt.js';
import { createClaude } from './claude.js';
export { beginClaudeLink, refreshClaudeLink, revokeClaudeLink } from './claude.js';

const billing = { chatgpt: 'chatgpt-plan', claude: 'claude-linked', local: 'local' };
const configKeys = {
  chatgpt: ['account', 'directory', 'onAuthorize'],
  claude: ['userProfileId', 'accessToken', 'expiresAt'],
  local: ['port'],
};

const messages = {
  INVALID_CONFIG: 'Check the selected provider and its required credentials.',
  INVALID_REQUEST: 'Check model, prompt and output limit. ChatGPT plan requests cannot set maxTokens.',
  CANCELLED: 'The request was cancelled.',
  TIMEOUT: 'Request timed out. Check usage before resubmitting.',
  CHATGPT_LOCKED: 'ChatGPT credentials locked. Wait for the active operation or check the recovery guide.',
  CHATGPT_STORAGE: 'ChatGPT plan login requires a POSIX host with private credential storage.',
  CHATGPT_INVALID_RESPONSE: 'ChatGPT authorization or response could not be verified.',
  CHATGPT_LOGIN_REQUIRED: 'Run ruflo ai-auth login chatgpt first.',
  CHATGPT_PLAN_REQUIRED: 'Authorize plan usage in ChatGPT.',
  CHATGPT_REVOKE_UNCONFIRMED: 'Disconnect Ruflo in ChatGPT settings to confirm revocation.',
  CHATGPT_RATE_LIMITED: 'Check the app limit in ChatGPT settings.',
  CLAUDE_AUTHORIZATION: 'Check the customer grant, billing link and spend cap.',
  LOCAL_ERROR: 'Check the local Ollama server and the installed model.',
  PROVIDER_ERROR: 'Provider request failed. No fallback attempted.',
};

export class AIAuthError extends Error {
  constructor(code) {
    super(messages[code]);
    this.code = code;
  }
}

function failure(code) {
  return new AIAuthError(code);
}

function only(obj, keys) {
  return (
    obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every((k) => keys.includes(k))
  );
}

async function protect(provider, signal, fn) {
  try {
    signal.throwIfAborted();
    return await fn();
  } catch (error) {
    if (signal.aborted) throw failure(signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'CANCELLED');
    if (provider === 'local') throw failure('LOCAL_ERROR');
    if (provider === 'claude' && [401, 402, 403, 429].includes(error?.status))
      throw failure('CLAUDE_AUTHORIZATION');
    if (typeof error?.code === 'string' && Object.hasOwn(messages, error.code)) throw failure(error.code);
    throw failure('PROVIDER_ERROR');
  }
}

/** Configure one provider per client. Requests cannot choose credentials, egress or payer. */
export function createAIAuth(options) {
  const provider = options?.provider;
  if (
    typeof provider !== 'string' ||
    !Object.hasOwn(configKeys, provider) ||
    !only(options, ['provider', ...configKeys[provider]])
  )
    throw failure('INVALID_CONFIG');
  let adapter;
  try {
    const { provider: _, ...config } = options;
    adapter = { chatgpt: createChatGPT, claude: createClaude, local: createLocal }[provider](config);
  } catch {
    throw failure('INVALID_CONFIG');
  }

  const client = {
    provider,
    billing: billing[provider],
    async generate(request) {
      if (!only(request, ['model', 'prompt', 'signal', 'maxTokens', 'timeoutMs']))
        throw failure('INVALID_REQUEST');
      const { model, prompt, signal, maxTokens, timeoutMs = 120000 } = request;
      if (
        typeof model !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(model) ||
        typeof prompt !== 'string' ||
        Buffer.byteLength(prompt) > 65536 ||
        !prompt.trim() ||
        (signal !== undefined && !(signal instanceof AbortSignal)) ||
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 120000 ||
        (maxTokens !== undefined &&
          (provider === 'chatgpt' || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 8192))
      )
        throw failure('INVALID_REQUEST');
      const deadline = AbortSignal.timeout(timeoutMs);
      const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
      return protect(provider, bounded, async () => {
        const text = await adapter.generate({
          model,
          prompt,
          signal: bounded,
          maxTokens: provider === 'chatgpt' ? undefined : (maxTokens ?? 512),
        });
        if (typeof text !== 'string' || !text.length) throw failure('PROVIDER_ERROR');
        return { provider, billing: billing[provider], model, text };
      });
    },
  };
  if (provider === 'chatgpt') {
    for (const action of ['login', 'logout', 'models']) {
      client[action] = ({ signal = AbortSignal.timeout(action === 'login' ? 180000 : 15000) } = {}) =>
        protect(provider, signal, () => adapter[action]({ signal }));
    }
  }
  return Object.freeze(client);
}
