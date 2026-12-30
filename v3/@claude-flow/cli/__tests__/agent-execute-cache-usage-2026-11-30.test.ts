/**
 * Dream Cycle 2026-11-30 (performance) — #5205.
 *
 * `agent_execute`'s live Anthropic path (`callAnthropicMessages()`) opts
 * every call into prompt caching (`cache_control: { type: 'ephemeral' }`)
 * but previously never read `cache_creation_input_tokens`/
 * `cache_read_input_tokens` back out of the response, so `totalTokens`
 * silently excluded every cached token, and the cost written to the
 * trajectory log (`CLAUDE_FLOW_ROUTER_TRAJECTORY=1`, `router-trajectory.ts`
 * -> `model-prices.ts`) priced cached calls as if caching never happened.
 *
 * This pins: (1) the two cache fields are now captured and folded into
 * `totalTokens`; (2) `costUsd()` now prices cache writes at 1.25x and cache
 * reads at 0.1x of the model's input rate when given cache token counts;
 * (3) a call with no cache tokens (the overwhelming common case prior to
 * this fix, and every non-Anthropic provider) is byte-identical to the
 * pre-#5205 formula in both layers.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { callAnthropicMessages } from '../src/mcp-tools/agent-execute-core.js';
import { costUsd, MODEL_PRICES } from '../src/ruvector/model-prices.js';
import {
  recordTrajectoryOutcome,
  __resetTrajectoryRecorderForTests,
} from '../src/ruvector/router-trajectory.js';

describe('callAnthropicMessages cache-token capture (#5205)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-real';
    delete process.env.RUFLO_PROVIDER;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OLLAMA_API_KEY;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...savedEnv };
  });

  function stubFetch(usage: Record<string, number>) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          id: 'msg_test',
          model: 'claude-sonnet-5',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage,
        }),
      }))
    );
  }

  it('discriminating: folds cache_creation_input_tokens + cache_read_input_tokens into totalTokens and usage', async () => {
    stubFetch({
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_input_tokens: 400,
      cache_read_input_tokens: 2000,
    });
    const r = await callAnthropicMessages({ prompt: 'ping', model: 'claude-sonnet-5' });
    expect(r.success).toBe(true);
    expect(r.usage).toBeDefined();
    expect(r.usage!.inputTokens).toBe(100);
    expect(r.usage!.outputTokens).toBe(50);
    expect(r.usage!.cacheCreationInputTokens).toBe(400);
    expect(r.usage!.cacheReadInputTokens).toBe(2000);
    // Pre-#5205 baseline computed totalTokens = 100 + 50 = 150, dropping the
    // 2400 cached tokens entirely — this is exactly what this test forbids.
    expect(r.usage!.totalTokens).toBe(100 + 50 + 400 + 2000);
  });

  it('control: a call with zero cache tokens is byte-identical to the pre-#5205 shape', async () => {
    stubFetch({ input_tokens: 10, output_tokens: 5 });
    const r = await callAnthropicMessages({ prompt: 'ping', model: 'claude-sonnet-5' });
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    expect(r.usage).not.toHaveProperty('cacheCreationInputTokens');
    expect(r.usage).not.toHaveProperty('cacheReadInputTokens');
  });

  it('control: an explicit-zero cache_creation/cache_read response is also byte-identical', async () => {
    stubFetch({ input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
    const r = await callAnthropicMessages({ prompt: 'ping', model: 'claude-sonnet-5' });
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  });
});

describe('costUsd cache-aware pricing (#5205)', () => {
  it('discriminating: prices cache writes at 1.25x and cache reads at 0.1x of the input rate', () => {
    const p = MODEL_PRICES['anthropic/claude-sonnet-4-6'];
    expect(p).toEqual({ in: 3.0, out: 15.0 });
    // 1000 input @ $3 + 500 output @ $15 + 400 cache-write @ $3*1.25 + 2000 cache-read @ $3*0.1
    const expected =
      (1000 * 3.0 + 500 * 15.0 + 400 * 3.0 * 1.25 + 2000 * 3.0 * 0.1) / 1_000_000;
    const actual = costUsd('anthropic/claude-sonnet-4-6', 1000, 500, 400, 2000);
    expect(actual).toBeCloseTo(expected, 10);
    // Sanity: strictly greater than ignoring cache entirely (pre-#5205 baseline
    // would return exactly this lower, cache-blind number).
    const blindToCache = costUsd('anthropic/claude-sonnet-4-6', 1000, 500);
    expect(actual).toBeGreaterThan(blindToCache);
  });

  it('control: omitting cache args is byte-identical to the pre-#5205 2-arg formula', () => {
    expect(costUsd('anthropic/claude-sonnet-4-6', 1000, 500)).toBeCloseTo(
      (1000 * 3.0 + 500 * 15.0) / 1_000_000,
      10
    );
    expect(costUsd('anthropic/claude-sonnet-4-6', 1000, 500, 0, 0)).toBeCloseTo(
      (1000 * 3.0 + 500 * 15.0) / 1_000_000,
      10
    );
  });

  it('control: no input/output/cache tokens at all still returns 0 (unknown-usage guard)', () => {
    expect(costUsd('anthropic/claude-sonnet-4-6', undefined, undefined)).toBe(0);
    expect(costUsd('anthropic/claude-sonnet-4-6', 0, 0, 0, 0)).toBe(0);
  });
});

describe('recordTrajectoryOutcome forwards cache tokens into cost_usd (#5205)', () => {
  let tmp: string;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'dream-5205-'));
  });
  afterEach(() => {
    process.env = { ...savedEnv };
    __resetTrajectoryRecorderForTests();
    if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
  });

  it('discriminating: a cached call is priced higher than an identical-input/output call with no cache', () => {
    const path = join(tmp, 'trajectories.jsonl');
    process.env.CLAUDE_FLOW_ROUTER_TRAJECTORY = '1';
    process.env.CLAUDE_FLOW_ROUTER_TRAJECTORY_PATH = path;
    __resetTrajectoryRecorderForTests();

    recordTrajectoryOutcome({
      task: 'cached call',
      quality: 1.0,
      source: 'agent-execute',
      tokens: { input: 1000, output: 500, cacheCreation: 400, cacheRead: 2000 },
      modelId: 'anthropic/claude-sonnet-4-6',
    });
    recordTrajectoryOutcome({
      task: 'uncached call',
      quality: 1.0,
      source: 'agent-execute',
      tokens: { input: 1000, output: 500 },
      modelId: 'anthropic/claude-sonnet-4-6',
    });

    const [cached, uncached] = readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(cached.tokens).toEqual({ input: 1000, output: 500, cacheCreation: 400, cacheRead: 2000 });
    expect(cached.cost_usd).toBeGreaterThan(uncached.cost_usd);
    // Pre-#5205 baseline: both rows would report the identical uncached cost_usd,
    // since cacheCreation/cacheRead weren't threaded through to costUsd() at all.
    const expectedCachedCost =
      (1000 * 3.0 + 500 * 15.0 + 400 * 3.0 * 1.25 + 2000 * 3.0 * 0.1) / 1_000_000;
    expect(cached.cost_usd).toBeCloseTo(expectedCachedCost, 10);
  });
});
