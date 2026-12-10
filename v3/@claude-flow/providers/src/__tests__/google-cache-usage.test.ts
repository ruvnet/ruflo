/**
 * Dream Cycle 2026-12-10 (performance): Gemini's usageMetadata.cachedContentTokenCount
 * was parsed nowhere, so transformResponse() always billed 100% of promptTokenCount at
 * the full rate even when a context-cache hit discounted it server-side (~90% off,
 * confirmed on Gemini's official pricing page) — the same bug class as the OpenAI
 * cache-usage fix in openai-cache-usage.test.ts (cached tokens are a SUBSET of
 * promptTokenCount, not additive like Anthropic's).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleProvider } from '../google-provider.js';
import { consoleLogger } from '../base-provider.js';

function provider(model = 'gemini-1.5-pro'): GoogleProvider {
  return new GoogleProvider({
    config: {
      provider: 'google',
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

describe('Gemini prompt-cache usage accounting', () => {
  it('discounts cached tokens for a model with a verified cached rate (gemini-1.5-pro)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      candidates: [{
        content: { parts: [{ text: 'ok' }], role: 'model' },
        finishReason: 'STOP',
      }],
      usageMetadata: {
        promptTokenCount: 1000,
        candidatesTokenCount: 50,
        totalTokenCount: 1050,
        cachedContentTokenCount: 800,
      },
    })));

    const google = provider('gemini-1.5-pro');
    await google.initialize();
    const response = await google.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(response.usage).toMatchObject({
      promptTokens: 1000,
      completionTokens: 50,
      totalTokens: 1050,
      cachedPromptTokens: 800,
    });
    // (200 uncached * 0.00125 + 800 cached * 0.000125) / 1000 = 0.00025 + 0.0001 = 0.00035
    expect(response.cost?.promptCost).toBeCloseTo(0.00035, 8);
    expect(response.cost?.completionCost).toBeCloseTo(0.00025, 8);
    expect(response.cost?.totalCost).toBeCloseTo(0.0006, 8);
  });

  it('falls back to the full rate for a model with no verified cached rate (gemini-2.0-flash)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      candidates: [{
        content: { parts: [{ text: 'ok' }], role: 'model' },
        finishReason: 'STOP',
      }],
      usageMetadata: {
        promptTokenCount: 1000,
        candidatesTokenCount: 50,
        totalTokenCount: 1050,
        cachedContentTokenCount: 800,
      },
    })));

    const google = provider('gemini-2.0-flash');
    await google.initialize();
    const response = await google.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(response.usage).toMatchObject({ cachedPromptTokens: 800 });
    // gemini-2.0-flash has no cachedPromptCostPer1k on file (free-tier rate is
    // already 0, so there is nothing to discount): full (zero) rate on all
    // 1000 tokens. 1000/1000 * 0 = 0.
    expect(response.cost?.promptCost).toBeCloseTo(0, 8);
  });

  it('keeps the existing usage/cost for a response with no cache details (regression)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      candidates: [{
        content: { parts: [{ text: 'ok' }], role: 'model' },
        finishReason: 'STOP',
      }],
      usageMetadata: {
        promptTokenCount: 100,
        candidatesTokenCount: 50,
        totalTokenCount: 150,
      },
    })));

    const google = provider('gemini-1.5-pro');
    await google.initialize();
    const response = await google.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(response.usage).toEqual({
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
    });
    // Byte-identical to pre-fix: 100/1000 * 0.00125 = 0.000125
    expect(response.cost?.promptCost).toBeCloseTo(0.000125, 8);
  });

  it('clamps a malformed cachedContentTokenCount > promptTokenCount instead of going cost-negative', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      candidates: [{
        content: { parts: [{ text: 'ok' }], role: 'model' },
        finishReason: 'STOP',
      }],
      usageMetadata: {
        promptTokenCount: 100,
        candidatesTokenCount: 50,
        totalTokenCount: 150,
        cachedContentTokenCount: 9999,
      },
    })));

    const google = provider('gemini-1.5-pro');
    await google.initialize();
    const response = await google.complete({
      messages: [{ role: 'user', content: 'hi' }],
    });

    // cachedTokens clamps to promptTokenCount (100), uncached clamps to 0, so
    // promptCost is entirely the cached rate on all 100 tokens:
    // 100/1000 * 0.000125 = 0.0000125. The raw (unclamped) 9999 is still
    // reported in usage.cachedPromptTokens for visibility.
    expect(response.usage.cachedPromptTokens).toBe(9999);
    expect(response.cost?.promptCost).toBeCloseTo(0.0000125, 8);
    expect(response.cost?.promptCost).toBeGreaterThanOrEqual(0);
  });
});
