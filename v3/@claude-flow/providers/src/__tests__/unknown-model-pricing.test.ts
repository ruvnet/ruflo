/**
 * A model missing from the built-in price table (only warned about at
 * startup) must still return the response, with a zero cost like the OpenAI
 * provider, instead of throwing or dropping the final stream event.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnthropicProvider } from '../anthropic-provider.js';
import { CohereProvider } from '../cohere-provider.js';
import { GoogleProvider } from '../google-provider.js';
import { consoleLogger } from '../base-provider.js';
import type { LLMStreamEvent } from '../types.js';

const request = { messages: [{ role: 'user' as const, content: 'hi' }] };
const zeroCost = { promptCost: 0, completionCost: 0, totalCost: 0, currency: 'USD' };
const options = (provider: 'anthropic' | 'cohere' | 'google') => ({
  config: { provider, apiKey: 'test-key', model: 'not-in-price-table' as const },
  logger: consoleLogger,
});

const cases = [
  {
    name: 'Anthropic',
    create: () => new AnthropicProvider(options('anthropic')),
    response: {
      id: 'msg_1',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    stream: [
      { type: 'message_start', message: { usage: { input_tokens: 10 } } },
      { type: 'message_delta', usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''),
  },
  {
    name: 'Cohere',
    create: () => new CohereProvider(options('cohere')),
    response: {
      response_id: 'r1',
      text: 'ok',
      finish_reason: 'COMPLETE',
      meta: { billed_units: { input_tokens: 10, output_tokens: 5 } },
    },
    stream: `${JSON.stringify({
      event_type: 'stream-end',
      response: { meta: { billed_units: { input_tokens: 10, output_tokens: 5 } } },
    })}\n`,
  },
  {
    name: 'Google',
    create: () => new GoogleProvider(options('google')),
    response: {
      candidates: [{ content: { parts: [{ text: 'ok' }], role: 'model' }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    },
    stream: `data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'ok' }], role: 'model' }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    })}\n\n`,
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(cases)('$name: model without a price entry', ({ create, response, stream }) => {
  it('complete() returns the response with zero cost', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(response))));
    const provider = create();
    await provider.initialize();

    const result = await provider.complete(request);

    expect(result.content).toBe('ok');
    expect(result.usage.totalTokens).toBe(15);
    expect(result.cost).toEqual(zeroCost);
  });

  it('streamComplete() still ends with a done event', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream)));
    const provider = create();
    await provider.initialize();

    const events: LLMStreamEvent[] = [];
    for await (const event of provider.streamComplete(request)) events.push(event);

    const done = events.find((e) => e.type === 'done');
    expect(done?.usage?.totalTokens).toBe(15);
    expect(done?.cost).toEqual(zeroCost);
  });
});
