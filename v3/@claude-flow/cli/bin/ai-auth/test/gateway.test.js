import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAIAuth } from '@ruvnet/ai-auth';

const input = { prompt: 'ping', model: 'tiny' };

test('a caller must name one payer and supply only its configuration', () => {
  for (const options of [
    undefined,
    {},
    { provider: 'auto' },
    { provider: 'toString' },
    { provider: 'local', accessToken: 'secret' },
    { provider: 'local', baseURL: 'https://example.org' },
    { provider: 'chatgpt', apiKey: 'secret' },
    { provider: 'claude', apiKey: 'secret' },
  ]) {
    assert.throws(() => createAIAuth(options), { code: 'INVALID_CONFIG' });
  }
});

test('validate before any I/O, including unsupported output caps', async () => {
  const local = createAIAuth({ provider: 'local' });
  for (const request of [
    undefined,
    {},
    { ...input, model: ' ' },
    { ...input, prompt: ' ' },
    { ...input, prompt: '😀'.repeat(16385) },
    { ...input, maxTokens: 0 },
    { ...input, maxTokens: 8193 },
    { ...input, maxTokens: 2.1 },
    { ...input, provider: 'chatgpt' },
    { ...input, timeoutMs: 0 },
  ]) {
    await assert.rejects(local.generate(request), { code: 'INVALID_REQUEST' });
  }
  await assert.rejects(createAIAuth({ provider: 'chatgpt' }).generate({ ...input, maxTokens: 1 }), {
    code: 'INVALID_REQUEST',
  });
});

test('cancellation does not expose a caller supplied reason', async () => {
  const local = createAIAuth({ provider: 'local' });
  await assert.rejects(local.generate({ ...input, signal: AbortSignal.abort('secret') }), {
    code: 'CANCELLED',
  });
});
