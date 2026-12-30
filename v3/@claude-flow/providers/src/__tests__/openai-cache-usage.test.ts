/**
 * Dream Cycle 2026-12-05 (performance): OpenAI's prompt_tokens_details.cached_tokens
 * was parsed nowhere, so transformResponse() always billed 100% of prompt_tokens at
 * the full rate even when a cache hit discounted it server-side (50% off for
 * gpt-4o/gpt-4o-mini, per OpenAI's official pricing page) — the same bug class as
 * the Anthropic cache-usage fix in anthropic-cache-usage.test.ts, but OpenAI's cached
 * tokens are a SUBSET of prompt_tokens, not additive like Anthropic's.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAIProvider } from '../openai-provider.js';
import { consoleLogger } from '../base-provider.js';

function provider(model = 'gpt-4o'): OpenAIProvider {
  return new OpenAIProvider({
    config: {
      provider: 'openai',
      apiKey: 'test-key',
      model,
    },
    logger: consoleLogger,
  });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpenAI prompt-cache usage accounting', () => {
  it('discounts cached tokens for a model with a verified cached rate (gpt-4o)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      id: 'chatcmpl_cache',
      object: 'chat.completion',
      created: 0,
      model: 'gpt-4o',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'ok' },
        finish_reason: 'stop',
      }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 50,
        total_tokens: 1050,
        prompt_tokens_details: { cached_tokens: 800 },
      },
    })));

    const openai = provider('gpt-4o');
    await openai.initialize();
    const response = await openai.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(response.usage).toMatchObject({
      promptTokens: 1000,
      completionTokens: 50,
      totalTokens: 1050,
      cachedPromptTokens: 800,
    });
    // (200 uncached * 0.0025 + 800 cached * 0.00125) / 1000 = 0.0005 + 0.001 = 0.0015
    expect(response.cost?.promptCost).toBeCloseTo(0.0015, 8);
    expect(response.cost?.completionCost).toBeCloseTo(0.0005, 8);
    expect(response.cost?.totalCost).toBeCloseTo(0.002, 8);
  });

  it('falls back to the full rate for a model with no verified cached rate (o1-mini)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      id: 'chatcmpl_cache_o1',
      object: 'chat.completion',
      created: 0,
      model: 'o1-mini',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'ok' },
        finish_reason: 'stop',
      }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 50,
        total_tokens: 1050,
        prompt_tokens_details: { cached_tokens: 800 },
      },
    })));

    const openai = provider('o1-mini');
    await openai.initialize();
    const response = await openai.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(response.usage).toMatchObject({ cachedPromptTokens: 800 });
    // No verified cachedPromptCostPer1k for o1-mini: full rate on all 1000 tokens.
    // 1000/1000 * 0.003 = 0.003
    expect(response.cost?.promptCost).toBeCloseTo(0.003, 8);
  });

  it('keeps the existing usage/cost for a response with no cache details (regression)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      id: 'chatcmpl_plain',
      object: 'chat.completion',
      created: 0,
      model: 'gpt-4o',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'ok' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    })));

    const openai = provider('gpt-4o');
    await openai.initialize();
    const response = await openai.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(response.usage).toEqual({
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
    });
    // Byte-identical to pre-fix: 100/1000 * 0.0025 = 0.00025
    expect(response.cost?.promptCost).toBeCloseTo(0.00025, 8);
  });

  it('clamps a malformed cached_tokens > prompt_tokens instead of going cost-negative', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      id: 'chatcmpl_malformed',
      object: 'chat.completion',
      created: 0,
      model: 'gpt-4o',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'ok' },
        finish_reason: 'stop',
      }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 50,
        total_tokens: 150,
        prompt_tokens_details: { cached_tokens: 9999 },
      },
    })));

    const openai = provider('gpt-4o');
    await openai.initialize();
    const response = await openai.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });

    // cachedTokens clamps to prompt_tokens (100), uncached clamps to 0, so
    // promptCost is entirely the cached rate on all 100 tokens:
    // 100/1000 * 0.00125 = 0.000125. The raw (unclamped) 9999 is still
    // reported in usage.cachedPromptTokens for visibility.
    expect(response.usage.cachedPromptTokens).toBe(9999);
    expect(response.cost?.promptCost).toBeCloseTo(0.000125, 8);
    expect(response.cost?.promptCost).toBeGreaterThanOrEqual(0);
  });
});
