import { describe, it, expect, vi, beforeEach } from 'vitest';

// Dream Cycle 2026-12-30 (performance): discriminating tests for
// TransformersEmbeddingService.embedBatch() batching the ONNX pipeline call
// instead of invoking it once per text. See embedding-service.ts.

const callLog: Array<string | string[]> = [];

function rowFor(text: string): number[] {
  let seed = 0;
  for (let i = 0; i < text.length; i++) seed += text.charCodeAt(i);
  return [seed % 97, text.length, (seed * 7) % 101];
}

function mockExtractor(input: string | string[]) {
  callLog.push(input);
  const texts = Array.isArray(input) ? input : [input];
  const rows = texts.map(rowFor);
  return Promise.resolve({
    data: Float32Array.from(rows.flat()),
    dims: [texts.length, rows[0]?.length ?? 0],
    tolist: () => rows,
  });
}

vi.mock('./transformers-loader.js', () => ({
  loadTransformersPipeline: vi.fn(async () => ({
    pipeline: vi.fn(async () => mockExtractor),
    source: '@huggingface/transformers',
    version: 'test',
  })),
}));

const { TransformersEmbeddingService } = await import('./embedding-service.js');

function makeService() {
  return new TransformersEmbeddingService({
    provider: 'transformers',
    cacheSize: 100,
    enableCache: true,
  });
}

describe('TransformersEmbeddingService.embedBatch batching', () => {
  beforeEach(() => {
    callLog.length = 0;
  });

  it('[discriminating] calls the ONNX pipeline exactly once for N uncached texts, not N times', async () => {
    const svc = makeService();
    const texts = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
    await svc.embedBatch(texts);
    expect(callLog.length).toBe(1);
    expect(callLog[0]).toEqual(texts);
  });

  it('[discriminating] preserves per-text correctness and original order under batching', async () => {
    const svc = makeService();
    const texts = ['one', 'two-longer-text', 'three'];
    const result = await svc.embedBatch(texts);
    texts.forEach((t, i) => {
      expect(Array.from(result.embeddings[i])).toEqual(rowFor(t));
    });
  });

  it('[discriminating] mixes cache hits and misses: pipeline called once with only the misses, order preserved', async () => {
    const svc = makeService();
    await svc.embed('cached-one');
    callLog.length = 0;

    const texts = ['cached-one', 'new-one', 'new-two'];
    const result = await svc.embedBatch(texts);

    expect(callLog.length).toBe(1);
    expect(callLog[0]).toEqual(['new-one', 'new-two']);
    texts.forEach((t, i) => {
      expect(Array.from(result.embeddings[i])).toEqual(rowFor(t));
    });
    expect(result.cacheStats).toEqual({ hits: 1, misses: 2 });
  });

  it('[discriminating] a single uncached text still returns a correctly shaped row (dims=[1,d] edge case)', async () => {
    const svc = makeService();
    const result = await svc.embedBatch(['solo']);
    expect(callLog.length).toBe(1);
    expect(Array.from(result.embeddings[0])).toEqual(rowFor('solo'));
  });

  it('[discriminating] embedBatch populates the cache so a later embed() call is a cache hit', async () => {
    const svc = makeService();
    await svc.embedBatch(['prime-me']);
    callLog.length = 0;
    const single = await svc.embed('prime-me');
    expect(single.cached).toBe(true);
    expect(callLog.length).toBe(0);
  });

  it('[control] empty batch makes zero pipeline calls and returns an empty array', async () => {
    const svc = makeService();
    const result = await svc.embedBatch([]);
    expect(callLog.length).toBe(0);
    expect(result.embeddings).toEqual([]);
  });

  it('[control] an all-cached batch makes zero pipeline calls', async () => {
    const svc = makeService();
    await svc.embed('only');
    callLog.length = 0;
    const result = await svc.embedBatch(['only']);
    expect(callLog.length).toBe(0);
    expect(result.cacheStats).toEqual({ hits: 1, misses: 0 });
  });
});
