/**
 * #5727 — agentdb_pattern-search parsed the 60-character search preview of a
 * legacy `pattern`-namespace entry, failed, and silently dropped the hit.
 * #5728 — agentdb_pattern-get reads one pattern by the id store/search return.
 *
 * The bridge registry is replaced with a mock controller set and the legacy
 * memory store (searchEntries/listEntries/getEntry) is mocked, so these tests
 * pin the tool contract without a real database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const searchEntries = vi.fn();
const listEntries = vi.fn();
const getEntry = vi.fn();

vi.mock('../src/memory/memory-initializer.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  searchEntries,
  listEntries,
  getEntry,
}));

const { __setMemoryBridgeRegistryForTests } = await import('../src/memory/memory-bridge.js');
const { agentdbTools, agentdbPatternSearch, agentdbPatternStore } = await import('../src/mcp-tools/agentdb-tools.js');
const { agentdbPatternGet } = await import('../src/mcp-tools/agentdb-inventory-tools.js');

type Res = Record<string, any>;
const search = (p: Record<string, unknown>) => agentdbPatternSearch.handler(p) as Promise<Res>;
const get = (p: Record<string, unknown>) => agentdbPatternGet.handler(p) as Promise<Res>;

function withControllers(controllers: Record<string, unknown>) {
  __setMemoryBridgeRegistryForTests({
    get: (n: string) => controllers[n] ?? null,
    getBackend: () => null,
    getHierarchicalFallback: () => null,
  });
}

/** What memory search returns for a stored value: 60 characters + '...'. */
const preview = (s: string) => s.substring(0, 60) + (s.length > 60 ? '...' : '');

const LONG = JSON.stringify({ pattern: 'When a deployment stalls on a lock, inspect the owner process before you delete anything.', confidence: 0.9 });
const SHORT = JSON.stringify({ pattern: 'release the lock owner', confidence: 0.9 });
const entry = (key: string, content: string) => ({
  id: `entry-${key}`, key, namespace: 'pattern', content, accessCount: 0,
  createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z', hasEmbedding: true, tags: ['general'],
});

let disableBridge: string | undefined;
beforeEach(() => {
  searchEntries.mockReset();
  listEntries.mockReset();
  getEntry.mockReset();
  listEntries.mockResolvedValue({ success: true, entries: [], total: 0 });
  disableBridge = process.env.CLAUDE_FLOW_DISABLE_BRIDGE;
});
afterEach(() => {
  __setMemoryBridgeRegistryForTests(null);
  if (disableBridge === undefined) delete process.env.CLAUDE_FLOW_DISABLE_BRIDGE;
  else process.env.CLAUDE_FLOW_DISABLE_BRIDGE = disableBridge;
});

describe('#5727 agentdb_pattern-search parses the full stored value, not the preview', () => {
  beforeEach(() => {
    // ReasoningBank ran and found nothing, so the legacy namespace is searched.
    withControllers({ reasoningBank: { searchPatterns: vi.fn().mockResolvedValue([]) } });
    searchEntries.mockResolvedValue({
      success: true,
      results: [
        { id: 'entry-long', key: 'long', content: preview(LONG), score: 0.83 },
        { id: 'entry-short', key: 'short', content: preview(SHORT), score: 0.46 },
      ],
    });
  });

  it('returns the long pattern first, read by key, instead of dropping it', async () => {
    expect(preview(LONG).endsWith('...')).toBe(true);
    getEntry.mockImplementation(async ({ key }: { key: string }) =>
      key === 'long' ? { success: true, found: true, entry: entry('long', LONG) } : { success: true, found: false });

    const r = await search({ query: 'deployment stalls on a lock owner', minConfidence: 0.1 });

    expect(r.results.map((x: Res) => x.patternId)).toEqual(['long', 'short']);
    expect(r.results[0]).toMatchObject({
      patternId: 'long',
      pattern: 'When a deployment stalls on a lock, inspect the owner process before you delete anything.',
      confidence: 0.9,
      score: 0.83,
    });
    expect(r.results[1]).toMatchObject({ patternId: 'short', pattern: 'release the lock owner', score: 0.46 });
    // The complete short value was not read again; the cut one was read by key.
    expect(getEntry).toHaveBeenCalledTimes(1);
    expect(getEntry).toHaveBeenCalledWith({ key: 'long', namespace: 'pattern' });
    expect(r.readError).toBeUndefined();
  });

  it('keeps a hit whose full value cannot be read, flagged, and reports the read error', async () => {
    getEntry.mockResolvedValue({ success: false, found: false, error: 'database is locked' });

    const r = await search({ query: 'deployment stalls', minConfidence: 0.1 });

    expect(r.results[0]).toMatchObject({ patternId: 'long', preview: preview(LONG), score: 0.83, unreadable: true });
    expect(r.results[1]).toMatchObject({ patternId: 'short', pattern: 'release the lock owner' });
    expect(r.readError).toBe('database is locked');
    expect(r.degraded).toBe(true);
    expect(r.noMatch).toBeUndefined();
  });

  it('keeps a stored value that is not a JSON pattern record, with its raw text', async () => {
    const text = 'Plain text stored in the pattern namespace by hand, longer than sixty characters.';
    searchEntries.mockResolvedValue({ success: true, results: [{ id: 'e', key: 'plain', content: preview(text), score: 0.7 }] });
    getEntry.mockResolvedValue({ success: true, found: true, entry: entry('plain', text) });

    const r = await search({ query: 'plain text' });

    expect(r.results).toEqual([{ patternId: 'plain', pattern: text, type: 'general', score: 0.7, unparsed: true }]);
  });
});

describe('#5728 agentdb_pattern-get', () => {
  it('is registered once, read-only, with ADR-112 guidance', () => {
    const names = agentdbTools.map(t => t.name);
    expect(names.filter(n => n === 'agentdb_pattern-get')).toHaveLength(1);
    expect(agentdbPatternGet.inputSchema.required).toEqual(['patternId']);
    expect(agentdbPatternGet.description).toMatch(/Use when/);
    expect(agentdbPatternGet.description).toMatch(/Read-only/);
    expect(agentdbPatternGet.description).toMatch(/unsupported/);
  });

  it('rejects a missing or oversized patternId before reading', async () => {
    const getPattern = vi.fn();
    withControllers({ reasoningBank: { getPattern } });
    for (const bad of [{}, { patternId: '' }, { patternId: '  ' }, { patternId: 'x'.repeat(201) }, { patternId: { id: 1 } }]) {
      expect(await get(bad)).toMatchObject({ success: false, code: 'invalid-argument' });
    }
    expect(getPattern).not.toHaveBeenCalled();
    expect(getEntry).not.toHaveBeenCalled();
  });

  it('round-trip: pattern-store id → pattern-get returns the pattern-list item fields, no embedding', async () => {
    const row = {
      id: 42, taskType: 'deploy', approach: 'blue/green', successRate: 0.9, uses: 3, avgReward: 0.5,
      tags: ['deploy'], metadata: { a: 1 }, createdAt: 1700000000, embedding: new Float32Array([1, 2]),
    };
    const rb = { storePattern: vi.fn().mockResolvedValue(42), getPattern: vi.fn((id: number) => (id === 42 ? row : null)) };
    withControllers({ reasoningBank: rb });

    const stored = await agentdbPatternStore.handler({ pattern: 'blue/green', type: 'deploy' }) as Res;
    expect(stored.patternId).toBe('42');
    const r = await get({ patternId: stored.patternId });

    expect(rb.getPattern).toHaveBeenCalledWith(42);
    const { embedding, ...item } = row;
    expect(r).toEqual({ success: true, controller: 'reasoningBank', found: true, pattern: item });
    expect(getEntry).not.toHaveBeenCalled();
    // A number is accepted too.
    expect(await get({ patternId: 42 })).toMatchObject({ found: true, pattern: { id: 42 } });
  });

  it('round-trip on the LocalReasoningBank: a pattern-… id from store is found', async () => {
    const bank = new Map<string, any>();
    const rb = {
      store: vi.fn((p: any) => { bank.set(p.id, { ...p, usageCount: 0, createdAt: 5 }); return true; }),
      findSimilar: vi.fn(() => []),
      get: vi.fn((id: string) => bank.get(id)),
    };
    withControllers({ reasoningBank: rb });

    const stored = await agentdbPatternStore.handler({ pattern: 'retry with backoff', type: 'recovery', confidence: 0.7 }) as Res;
    const r = await get({ patternId: stored.patternId });

    expect(r).toMatchObject({
      success: true, controller: 'reasoningBank', found: true,
      pattern: { id: stored.patternId, taskType: 'recovery', approach: 'retry with backoff', successRate: 0.7, uses: 0 },
    });
  });

  it('finds a legacy pattern-namespace id that pattern-search returns', async () => {
    withControllers({ reasoningBank: { searchPatterns: vi.fn().mockResolvedValue([]), getPattern: vi.fn(() => null) } });
    searchEntries.mockResolvedValue({ success: true, results: [{ id: 'entry-long', key: 'long', content: preview(LONG), score: 0.8 }] });
    getEntry.mockImplementation(async ({ key }: { key: string }) =>
      key === 'long' ? { success: true, found: true, entry: entry('long', LONG) } : { success: true, found: false });

    const hit = (await search({ query: 'deployment' })).results[0];
    const r = await get({ patternId: hit.patternId });

    expect(r).toEqual({
      success: true,
      controller: 'pattern-namespace',
      found: true,
      pattern: {
        id: 'long', taskType: 'general',
        approach: 'When a deployment stalls on a lock, inspect the owner process before you delete anything.',
        successRate: 0.9, uses: null, avgReward: null, tags: ['general'], metadata: {}, createdAt: '2027-01-01T00:00:00.000Z',
      },
    });
  });

  it('with the bridge off, reads the legacy namespace (what pattern-store falls back to)', async () => {
    __setMemoryBridgeRegistryForTests(null);
    process.env.CLAUDE_FLOW_DISABLE_BRIDGE = '1';
    getEntry.mockResolvedValue({ success: true, found: true, entry: entry('pattern-1-abc', SHORT) });

    expect(await get({ patternId: 'pattern-1-abc' })).toMatchObject({
      success: true, controller: 'pattern-namespace', found: true, pattern: { id: 'pattern-1-abc', approach: 'release the lock owner' },
    });
  });

  it('found:false only when every store was read cleanly', async () => {
    withControllers({ reasoningBank: { getPattern: vi.fn(() => null) } });
    getEntry.mockResolvedValue({ success: true, found: false });
    expect(await get({ patternId: '999' })).toEqual({
      success: true, found: false, pattern: null, searched: ['reasoningBank', 'pattern-namespace'],
    });
    expect(await get({ patternId: 'nope' })).toMatchObject({ success: true, found: false, pattern: null });
  });

  it('a failed read is an error, not found:false', async () => {
    withControllers({ reasoningBank: { getPattern: vi.fn(() => { throw new Error('SQLITE_CORRUPT'); }) } });
    const native = await get({ patternId: '7' });
    expect(native).toMatchObject({ success: false, error: 'SQLITE_CORRUPT' });
    expect(native).not.toHaveProperty('found');

    withControllers({ reasoningBank: { getPattern: vi.fn(() => null) } });
    getEntry.mockResolvedValue({ success: false, found: false, error: 'database is locked' });
    const legacy = await get({ patternId: 'pattern-x' });
    expect(legacy).toMatchObject({ success: false, controller: 'pattern-namespace', error: 'database is locked' });
    expect(legacy).not.toHaveProperty('found');
  });

  it('a numeric id with no readable ReasoningBank is unsupported, not found:false', async () => {
    withControllers({ reasoningBank: { storePattern: vi.fn() } });
    getEntry.mockResolvedValue({ success: true, found: false });
    const r = await get({ patternId: '12' });
    expect(r).toMatchObject({ success: false, code: 'unsupported' });
    expect(r).not.toHaveProperty('found');
  });
});
