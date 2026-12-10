/**
 * Regression guard for #5349 — `memory_search` answered normally while the
 * embedder backend was `mock`, with scores near 0 and no signal anywhere in
 * the response. An agent using memory got no warning that semantic search
 * was running on hash vectors.
 *
 * Fix: the search layer threads `embeddingBackend` up from
 * `bridgeSearchEntries` / `searchEntries`, and the `memory_search` handler
 * attaches the same `warning` `embeddings_status` already uses while the
 * backend is `mock` — on both the plain and the smart (SmartRetrieval)
 * return paths. A real backend stays silent.
 *
 * The search layer itself is mocked here (the threading is covered at the
 * bridge level by memory-search-embedding-backend-5349.test.ts); this suite
 * asserts what the MCP tool handler does with the backend it is given.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RawSearchRequest } from '../../memory/src/smart-retrieval.js';

vi.mock('fs', () => ({
  existsSync: vi.fn(() => false), mkdirSync: vi.fn(), readdirSync: vi.fn(() => []),
  readFileSync: vi.fn(() => '{}'), unlinkSync: vi.fn(), writeFileSync: vi.fn(),
}));

const { searchEntries } = vi.hoisted(() => ({ searchEntries: vi.fn() }));
vi.mock('../src/memory/memory-initializer.js', () => ({
  searchEntries,
  storeEntry: vi.fn(), listEntries: vi.fn(), getEntry: vi.fn(), deleteEntry: vi.fn(),
  initializeMemoryDatabase: vi.fn(),
  checkMemoryInitialization: vi.fn(async () => ({ initialized: true })),
}));

const entry = (key: string, score: number) => ({
  id: key, key, content: JSON.stringify({ note: key }), score, namespace: 'test',
  provenanceType: 'tool_result', embedding: [1, 0, 0],
});

let memoryModuleFactory: () => object | Promise<object>;
async function search(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  // Register once per search: two queued doMock calls for this resolved ID
  // can finish out of order while Vite resolves their module IDs.
  vi.doMock('/@id/@claude-flow/memory', memoryModuleFactory);
  const { memoryTools } = await import('../src/mcp-tools/memory-tools.js');
  return memoryTools.find(t => t.name === 'memory_search')!.handler(input) as Promise<Record<string, unknown>>;
}

beforeEach(() => {
  vi.resetModules();
  searchEntries.mockReset();
  // Run the actual pipeline from this checkout. Only the store/initialization
  // are faked; this exercises the real MCP handler. The CLI's
  // externalize-optional-deps plugin rewrites this dynamic import to /@id/...;
  // mock that resolved ID so Vitest 4 intercepts the import.
  memoryModuleFactory = async () => import('../../memory/src/smart-retrieval.js');
});
afterEach(() => vi.restoreAllMocks());

describe('memory_search mock-embedder warning (#5349)', () => {
  it('plain search warns while the backend is mock', async () => {
    searchEntries.mockResolvedValue({ success: true, results: [entry('a', 0.1)], searchTime: 1, embeddingBackend: 'mock' });
    const result = await search({ query: 'alpha' });
    // Pre-fix: no `warning` field at all — the response looked healthy.
    expect(result.warning).toMatch(/not semantically meaningful/i);
  });

  it('plain search stays silent while the backend is onnx', async () => {
    searchEntries.mockResolvedValue({ success: true, results: [entry('a', 0.6)], searchTime: 1, embeddingBackend: 'onnx' });
    const result = await search({ query: 'alpha' });
    expect(result.warning).toBeUndefined();
  });

  it('smart search warns while the backend is mock', async () => {
    searchEntries.mockResolvedValue({ success: true, results: [entry('a', 0.6)], searchTime: 1, embeddingBackend: 'mock' });
    const result = await search({ query: 'alpha', smart: true });
    expect(result.backend).toBe('SmartRetrieval (RRF + MMR + Recency)');
    // Pre-fix: the smart path returned no warning either, even though every
    // underlying raw search ran on the mock backend.
    expect(result.warning).toMatch(/not semantically meaningful/i);
  });

  it('smart search stays silent while the backend is onnx', async () => {
    searchEntries.mockResolvedValue({ success: true, results: [entry('a', 0.6)], searchTime: 1, embeddingBackend: 'onnx' });
    const result = await search({ query: 'alpha', smart: true });
    expect(result.warning).toBeUndefined();
  });
});
