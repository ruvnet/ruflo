import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

// vitest.config.ts marks `@ruvector/*` external, which on Windows leaves the
// bare specifier unresolvable, so the index would never build and these tests
// would pass without exercising it. Load the installed package by file URL.
async function loadRealRabitq() {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@ruvector/rabitq-wasm');
  const mod = await import(/* @vite-ignore */ pathToFileURL(entry).href);
  mod.initSync({ module: readFileSync(join(dirname(entry), 'ruvector_rabitq_wasm_bg.wasm')) });
  return { RabitqIndex: mod.RabitqIndex, initSync: mod.initSync, version: mod.version };
}

async function useRealRabitq(): Promise<void> {
  const rabitq = await import('../src/memory/rabitq-index.js');
  rabitq._setRabitqModuleLoaderForTest(loadRealRabitq);
}

const DIMENSIONS = 384;

function vectorFor(seed: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < DIMENSIONS; i++) {
    out.push(Math.sin(seed * 0.7 + i * 0.11) * Math.cos(seed * 1.3 + i * 0.03));
  }
  return out;
}

/** Deterministic pseudo-random vector, independent of the `vectorFor` family. */
function randomVectorFor(seed: number): number[] {
  let state = seed | 0;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out: number[] = [];
  for (let i = 0; i < DIMENSIONS; i++) out.push(next() * 2 - 1);
  return out;
}

function blend(a: number[], b: number[], weightOfB: number): number[] {
  return a.map((v, i) => v + b[i] * weightOfB);
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const mag = Math.sqrt(na * nb);
  return mag === 0 ? 0 : dot / mag;
}

interface Row { key: string; namespace: string; vector: number[] }

let rowCounter = 0;

async function addRow(dbPath: string, row: Row): Promise<boolean> {
  const bridge = await import('../src/memory/memory-bridge.js');
  const id = `00000000-0000-4000-8000-${String(rowCounter++).padStart(12, '0')}`;
  const written = await bridge.bridgeAddEmbedding(
    id,
    row.vector,
    { id, key: row.key, namespace: row.namespace, content: row.key },
    dbPath,
  );
  return written === true;
}

/** Seed a real store and return its path, or null when the bridge is missing. */
async function seedStore(root: string, rows: Row[]): Promise<string | null> {
  const dbPath = join(root, 'memory.db');
  const bridge = await import('../src/memory/memory-bridge.js');
  const { initializeMemoryDatabase } = await import('../src/memory/memory-initializer.js');

  await initializeMemoryDatabase({ dbPath, force: true, verbose: false });
  if (!(await bridge.bridgeGetVectorSearchStatus(dbPath))) return null;

  for (const row of rows) {
    if (!(await addRow(dbPath, row))) return null;
  }
  return dbPath;
}

describe('RaBitQ pre-filter never hides stored rows (native bridge)', { timeout: 60_000 }, () => {
  let root: string;

  beforeEach(async () => {
    vi.resetModules();
    // The bridge is off by default on Windows (#3024); without the opt-in these
    // tests would return early there and pass without checking anything.
    vi.stubEnv('CLAUDE_FLOW_ENABLE_NATIVE_BRIDGE_ON_WINDOWS', '1');
    await useRealRabitq();
    root = mkdtempSync(join(tmpdir(), 'ruflo-rabitq-stale-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    try { await (await import('../src/memory/memory-bridge.js')).shutdownBridge(); } catch { /* not opened */ }
    rmSync(root, { recursive: true, force: true });
  });

  const base: Row[] = Array.from({ length: 12 }, (_, i) => ({
    key: `emb-${i}`, namespace: 'test', vector: vectorFor(i),
  }));

  it('finds a row stored after the index was built, in the same process', async () => {
    const dbPath = await seedStore(root, base);
    if (!dbPath) return; // bridge unavailable in this environment

    const bridge = await import('../src/memory/memory-bridge.js');
    const rabitq = await import('../src/memory/rabitq-index.js');

    // The first search builds the index from the 12 rows above.
    const first = await bridge.bridgeSearchBruteForceCosine(vectorFor(0), { k: 3 }, dbPath);
    expect(first![0].key).toBe('emb-0');
    expect(rabitq.getRabitqStatus().vectorCount).toBe(12);

    // A near-duplicate of emb-0: only 1 of 13 rows is new, well under the 20%
    // drift that used to be the only rebuild trigger.
    const fresh = blend(vectorFor(0), randomVectorFor(77), 0.15);
    expect(await addRow(dbPath, { key: 'emb-new', namespace: 'test', vector: fresh })).toBe(true);

    const second = await bridge.bridgeSearchBruteForceCosine(fresh, { k: 3 }, dbPath);
    expect(second).not.toBeNull();
    expect(second![0].key).toBe('emb-new');
    expect(second![0].score).toBeCloseTo(1, 6);
  });

  it('drops an index the store has outgrown and rebuilds it once the retry window opens', async () => {
    const dbPath = await seedStore(root, base);
    if (!dbPath) return; // bridge unavailable in this environment

    const rabitq = await import('../src/memory/rabitq-index.js');
    expect(await rabitq.ensureRabitqIndex({ dbPath, dimensions: DIMENSIONS })).toBe(true);
    const builtAt = rabitq.getRabitqStatus().builtAt;

    expect(await addRow(dbPath, { key: 'emb-late', namespace: 'test', vector: vectorFor(40) })).toBe(true);

    // Still inside the 60 s retry window: the old index must not answer.
    expect(await rabitq.ensureRabitqIndex({ dbPath, dimensions: DIMENSIONS })).toBe(false);
    expect(rabitq.getRabitqStatus().initialized).toBe(false);
    expect(await rabitq.searchRabitq(vectorFor(40), { k: 3 })).toBeNull();

    // Once the window opens, the next search rebuilds with the new row.
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 61_000);
    expect(await rabitq.ensureRabitqIndex({ dbPath, dimensions: DIMENSIONS })).toBe(true);
    expect(rabitq.getRabitqStatus().vectorCount).toBe(13);
    expect(rabitq.getRabitqStatus().builtAt).not.toBe(builtAt);
    const hits = await rabitq.searchRabitq(vectorFor(40), { k: 1 });
    expect(hits![0].key).toBe('emb-late');
  });

  it('returns the whole top-k of a small namespace, not just the rows that reached the window', async () => {
    const query = randomVectorFor(999);
    // 40 rows close to the query (cosine ~0.93) fill the candidate window.
    const big: Row[] = Array.from({ length: 40 }, (_, i) => ({
      key: `big-${i}`, namespace: 'big', vector: blend(query, randomVectorFor(100 + i), 0.4),
    }));
    // One exact match, then five rows far below every 'big' row (cosine ~0.3).
    const small: Row[] = [
      { key: 'small-0', namespace: 'small', vector: query },
      ...Array.from({ length: 5 }, (_, j) => ({
        key: `small-${j + 1}`, namespace: 'small', vector: blend(randomVectorFor(200 + j), query, 0.3),
      })),
    ];
    const dbPath = await seedStore(root, [...big, ...small]);
    if (!dbPath) return; // bridge unavailable in this environment

    const bridge = await import('../src/memory/memory-bridge.js');
    const results = await bridge.bridgeSearchBruteForceCosine(
      query, { k: 5, namespace: 'small', threshold: -1 }, dbPath,
    );

    const expected = [...small]
      .sort((a, b) => cosine(query, b.vector) - cosine(query, a.vector))
      .slice(0, 5)
      .map(r => r.key);
    expect(results).not.toBeNull();
    expect(results!.map(r => r.key)).toEqual(expected);
    for (const r of results!) expect(r.namespace).toBe('small');
  });
});

// The sql.js path generates embeddings from text, so these use real texts and
// compare against what the exhaustive scan returns for the same query.
describe('RaBitQ pre-filter never hides stored rows (sql.js, the Windows default)', { timeout: 120_000 }, () => {
  let dbPath: string;
  let root: string;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '1');
    vi.stubEnv('CLAUDE_FLOW_ENCRYPT_AT_REST', '0');
    await useRealRabitq();
    root = mkdtempSync(join(tmpdir(), 'ruflo-rabitq-sqljs-'));
    dbPath = join(root, 'memory.db');
    const { initializeMemoryDatabase } = await import('../src/memory/memory-initializer.js');
    expect((await initializeMemoryDatabase({ dbPath, migrate: false })).success).toBe(true);
  });

  afterEach(() => {
    vi.doUnmock('../src/memory/rabitq-index.js');
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function store(key: string, value: string, namespace = 'proj'): Promise<void> {
    const { storeEntry } = await import('../src/memory/memory-initializer.js');
    const r = await storeEntry({ dbPath, key, value, namespace });
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
  }

  async function search(query: string, options: { namespace?: string; limit?: number } = {}) {
    const { searchEntries } = await import('../src/memory/memory-initializer.js');
    const r = await searchEntries({ dbPath, query, namespace: options.namespace ?? 'proj', limit: options.limit ?? 3 });
    expect(r.error).toBeUndefined();
    return r.results;
  }

  const topics = [
    'postgres connection pooling limits', 'react component rendering speed',
    'docker image layer caching', 'oauth token refresh flow', 'kubernetes pod autoscaling',
    'css grid layout tricks', 'redis cache eviction policy', 'git rebase workflow',
    'python asyncio event loop', 'nginx reverse proxy headers', 'terraform state locking',
    'graphql schema stitching', 'rust borrow checker errors', 'kafka consumer lag',
    'webpack bundle splitting',
  ];

  it('finds an entry stored after the first search built the index', async () => {
    for (let i = 0; i < topics.length; i++) await store(`k${i}`, topics[i]);
    expect((await search('redis cache eviction policy'))[0].key).toBe('k6');
    const rabitq = await import('../src/memory/rabitq-index.js');
    expect(rabitq.getRabitqStatus().initialized).toBe(true);

    // Close to k6, so the stale index still had a candidate to answer with.
    const note = 'redis cache eviction policy changed to LFU for login sessions';
    await store('decision', note);
    const hits = await search(note);
    expect(hits[0].key).toBe('decision');
    expect(hits[0].score).toBeCloseTo(1, 4);

    // The stale index is not kept for good: once the 60 s retry window opens,
    // the next search rebuilds it with the new entry and serves from it again.
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 61_000);
    expect((await search(note))[0].key).toBe('decision');
    expect(rabitq.getRabitqStatus().initialized).toBe(true);
    expect(rabitq.getRabitqStatus().vectorCount).toBe(topics.length + 1);
  });

  it('returns what the exhaustive scan returns for a namespace-filtered query', async () => {
    for (let i = 0; i < 40; i++) {
      await store(`big${i}`, `database connection pool tuning for service ${i}`, 'big');
    }
    const small = [
      'database connection pool tuning',
      'swimming pool maintenance schedule',
      'connection string format for the staging database',
      'tuning a guitar before the concert',
      'service mesh retry budget',
      'thread pool sizing for batch jobs',
    ];
    for (let i = 0; i < small.length; i++) await store(`small${i}`, small[i], 'small');

    const query = 'database connection pool tuning';
    const indexed = await search(query, { namespace: 'small', limit: 5 });
    const rabitq = await import('../src/memory/rabitq-index.js');
    expect(rabitq.getRabitqStatus().initialized).toBe(true);

    // Same query with the pre-filter switched off: the authoritative answer.
    vi.resetModules();
    vi.doMock('../src/memory/rabitq-index.js', () => ({
      ensureRabitqIndex: async () => false,
      searchRabitq: async () => null,
    }));
    const exhaustive = await search(query, { namespace: 'small', limit: 5 });

    expect(exhaustive.length).toBeGreaterThan(1);
    expect(indexed.map(r => r.key)).toEqual(exhaustive.map(r => r.key));
  });
});
