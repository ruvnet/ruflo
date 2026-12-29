/**
 * Streaming must report the usage the API sends, like complete() does,
 * instead of an estimate (OpenAI: completionTokens always 100) or a value
 * derived from one (Gemini: totalTokenCount minus estimated prompt).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAIProvider } from '../openai-provider.js';
import { GoogleProvider } from '../google-provider.js';
import { consoleLogger } from '../base-provider.js';
import type { LLMStreamEvent } from '../types.js';

function sseResponse(chunks: unknown[]): Response {
  const body = chunks
    .map((c) => `data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`)
    .join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function doneEvent(stream: AsyncIterable<LLMStreamEvent>): Promise<LLMStreamEvent> {
  const events: LLMStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events.find((e) => e.type === 'done')!;
}

const request = { messages: [{ role: 'user' as const, content: 'hi' }] };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('streaming usage accounting', () => {
  it('OpenAI: requests usage and reports it, with the cached-token discount', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => sseResponse([
      { choices: [{ delta: { content: 'ok' } }], usage: null },
      {
        choices: [],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 500,
          total_tokens: 1500,
          prompt_tokens_details: { cached_tokens: 800 },
        },
      },
      '[DONE]',
    ]));
    vi.stubGlobal('fetch', fetchMock);

    const openai = new OpenAIProvider({
      config: { provider: 'openai', apiKey: 'test-key', model: 'gpt-4o' },
      logger: consoleLogger,
    });
    await openai.initialize();
    fetchMock.mockClear();
    const done = await doneEvent(openai.streamComplete(request));

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(done.usage).toEqual({
      promptTokens: 1000,
      completionTokens: 500,
      totalTokens: 1500,
      cachedPromptTokens: 800,
    });
    const pricing = openai.capabilities.pricing['gpt-4o'];
    expect(done.cost?.promptCost).toBeCloseTo(
      0.2 * pricing.promptCostPer1k +
        0.8 * (pricing.cachedPromptCostPer1k ?? pricing.promptCostPer1k),
      8
    );
    expect(done.cost?.completionCost).toBeCloseTo(0.5 * pricing.completionCostPer1k, 8);
  });

  it('Gemini: reports usageMetadata from the last chunk, with the cached-token discount', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([
      {
        candidates: [{ content: { parts: [{ text: 'ok' }], role: 'model' } }],
        usageMetadata: { promptTokenCount: 1000, totalTokenCount: 1000 },
      },
      {
        candidates: [{ content: { parts: [{ text: '!' }], role: 'model' }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 1000,
          candidatesTokenCount: 50,
          totalTokenCount: 1050,
          cachedContentTokenCount: 800,
        },
      },
    ])));

    const google = new GoogleProvider({
      config: { provider: 'google', apiKey: 'test-key', model: 'gemini-1.5-pro' },
      logger: consoleLogger,
    });
    await google.initialize();
    const done = await doneEvent(google.streamComplete(request));

    expect(done.usage).toEqual({
      promptTokens: 1000,
      completionTokens: 50,
      totalTokens: 1050,
      cachedPromptTokens: 800,
    });
    // (200 uncached * 0.00125 + 800 cached * 0.000125) / 1000
    expect(done.cost?.promptCost).toBeCloseTo(0.00035, 8);
    expect(done.cost?.completionCost).toBeCloseTo(0.00025, 8);
    expect(done.cost?.totalCost).toBeCloseTo(0.0006, 8);
  });
});
