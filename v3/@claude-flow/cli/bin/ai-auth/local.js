import { request } from 'node:http';

const MAX_BYTES = 1024 * 1024;
const modelPattern = /^(?:[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?::[a-z0-9][a-z0-9._-]*)?$/i;

function isRemote(entry) {
  return entry.remote_host != null || entry.remote_model != null;
}

// No redirects, DNS resolution, process proxy agent, or caller supplied headers.
async function ollama(port, path, signal, payload) {
  signal.throwIfAborted();
  const body = payload && JSON.stringify(payload);
  const response = await new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        agent: false,
        signal,
        method: body ? 'POST' : 'GET',
        headers: body
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
          : {},
      },
      resolve,
    );
    req.on('error', reject);
    req.end(body);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error('Ollama refused request');
  }

  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new Error('Ollama response too large');
    chunks.push(chunk);
  }
  // A JSON parser error can include an excerpt of a sensitive response.
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Invalid Ollama response');
  }
}

/** Requires a trusted local Ollama service. Disable cloud on that service with OLLAMA_NO_CLOUD=1. */
export function createLocal({ port = 11434 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Ollama port');
  return {
    async generate({ model, prompt, maxTokens, signal = AbortSignal.timeout(120_000) }) {
      if (
        typeof model !== 'string' ||
        model.length > 200 ||
        !modelPattern.test(model) ||
        /cloud/i.test(model)
      ) {
        throw new Error('Expected a local Ollama model name');
      }
      if (!Number.isSafeInteger(maxTokens) || maxTokens < 1)
        throw new Error('Expected a positive token limit');

      // A harmless looking alias can represent a remote model. Preflight before sending the prompt.
      const { models } = await ollama(port, '/api/tags', signal);
      const name = model.includes(':') ? model : model + ':latest';
      const entry = Array.isArray(models) && models.find((m) => m.name === name);
      if (!entry || isRemote(entry) || !Number.isSafeInteger(entry.size) || entry.size <= 0) {
        throw new Error('Local model unavailable');
      }

      const result = await ollama(port, '/api/generate', signal, {
        model,
        prompt,
        stream: false,
        options: { num_predict: maxTokens },
      });
      if (result?.done !== true || result.error || isRemote(result) || typeof result.response !== 'string') {
        throw new Error('Invalid local generation');
      }
      return result.response;
    },
  };
}
