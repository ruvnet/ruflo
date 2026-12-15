import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type {
  IMemoryBackend,
  MemoryEntry,
  MemoryEntryUpdate,
  MemoryQuery,
  SearchOptions,
  SearchResult,
  BackendStats,
  HealthCheckResult,
  MemoryType,
} from './types.js';
import { HNSWIndex } from './hnsw-index.js';

// ----------------------------------------------------------------------------
// RvfVectorIndex — RvfBackend's vector index, backed by the canonical
// `HNSWIndex` from `src/hnsw-index.ts` (ADR-125: one HNSW implementation).
//
// It replaces the inlined `HnswLite`, whose search seeded from the first
// `efConstruction` vectors in insertion order and BFS'd over a flat
// neighbour graph: on 5,000 random 384-dim unit vectors it reached
// recall@10 = 0.091 against exact search (0.079 at 1536-dim), and every
// insert was an O(n) brute-force scan. HNSWIndex measured 0.888 (384-dim)
// and 0.744 (1536-dim) on the same data, 0.990 on clustered data.
// @ruvector/diskann was also measured (0.896 / 0.739) but a vector inserted
// after build() is not searchable until a full rebuild (3.6 s at 1k vectors),
// which breaks store()-then-search(); see the RvfBackend recall test.
//
// Small indexes (<= EXACT_SEARCH_MAX vectors) are searched exactly, so the
// common small memory store keeps recall 1.0. Embeddings whose length does not
// match the configured dimensions are kept out of the graph (HNSWIndex
// rejects them) and are only reachable through the exact scan. Not exported.
// ----------------------------------------------------------------------------

interface HnswSearchResult {
  id: string;
  score: number;
}

/** Below this many indexed vectors, search() is an exact scan. */
const EXACT_SEARCH_MAX = 1000;

class RvfVectorIndex {
  private readonly vectors = new Map<string, Float32Array>();
  private readonly graph: HNSWIndex;
  private readonly dimensions: number;
  private readonly efConstruction: number;
  private readonly metric: 'cosine' | 'euclidean' | 'dot';

  constructor(dimensions: number, m: number, efConstruction: number, metric: 'cosine' | 'euclidean' | 'dot') {
    this.dimensions = dimensions;
    this.efConstruction = efConstruction;
    this.metric = metric;
    this.graph = new HNSWIndex({
      dimensions,
      M: m,
      efConstruction,
      // RvfBackend never capped its index; keep that (maxElements is advisory
      // in RvfBackendConfig).
      maxElements: Number.MAX_SAFE_INTEGER,
      metric,
    });
  }

  get size(): number { return this.vectors.size; }

  async add(id: string, vector: Float32Array): Promise<void> {
    if (this.vectors.has(id)) await this.remove(id);
    this.vectors.set(id, vector);
    if (vector.length === this.dimensions) await this.graph.addPoint(id, vector);
  }

  async remove(id: string): Promise<void> {
    if (!this.vectors.delete(id)) return;
    if (this.graph.has(id)) await this.graph.removePoint(id);
  }

  async search(query: Float32Array, k: number, threshold?: number): Promise<HnswSearchResult[]> {
    if (this.vectors.size === 0 || k <= 0) return [];
    if (this.vectors.size <= EXACT_SEARCH_MAX || query.length !== this.dimensions) {
      return this.exact(query, k, threshold);
    }
    const ef = Math.max(k, this.efConstruction);
    const raw = await this.graph.search(query, k, ef);
    const out: HnswSearchResult[] = [];
    for (const r of raw) {
      if (!this.vectors.has(r.id)) continue;
      const score = this.toScore(r.distance);
      if (threshold !== undefined && score < threshold) continue;
      out.push({ id: r.id, score });
    }
    return out;
  }

  /** Exact top-k among the given ids, scored with the index metric. */
  exactAmong(query: Float32Array, ids: Iterable<string>, k: number, threshold?: number): HnswSearchResult[] {
    const results: HnswSearchResult[] = [];
    for (const id of ids) {
      const vec = this.vectors.get(id);
      if (!vec || vec.length !== query.length) continue;
      const score = this.similarity(query, vec);
      if (threshold !== undefined && score < threshold) continue;
      results.push({ id, score });
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, k);
  }

  private exact(query: Float32Array, k: number, threshold?: number): HnswSearchResult[] {
    const results: HnswSearchResult[] = [];
    for (const [id, vec] of this.vectors) {
      if (vec.length !== query.length) continue;
      const score = this.similarity(query, vec);
      if (threshold !== undefined && score < threshold) continue;
      results.push({ id, score });
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, k);
  }

  /** Map HNSWIndex distances back to the similarity scale RvfBackend reports. */
  private toScore(distance: number): number {
    if (this.metric === 'dot') return -distance;
    if (this.metric === 'euclidean') return 1 / (1 + distance);
    return 1 - distance;
  }

  private similarity(a: Float32Array, b: Float32Array): number {
    if (this.metric === 'dot') return dotProduct(a, b);
    if (this.metric === 'euclidean') return 1 / (1 + euclideanDistance(a, b));
    return cosineSimilarity(a, b);
  }
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function dotProduct(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function euclideanDistance(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; sum += d * d; }
  return Math.sqrt(sum);
}

/** Validate a file path is safe (no null bytes, no traversal above root) */
function validatePath(p: string): void {
  if (p === ':memory:') return;
  if (p.includes('\0')) throw new Error('Path contains null bytes');
  const resolved = resolve(p);
  if (resolved.includes('\0')) throw new Error('Resolved path contains null bytes');
}

export interface RvfBackendConfig {
  databasePath: string;
  dimensions?: number;
  metric?: 'cosine' | 'euclidean' | 'dot';
  quantization?: 'fp32' | 'fp16' | 'int8';
  hnswM?: number;
  hnswEfConstruction?: number;
  maxElements?: number;
  verbose?: boolean;
  defaultNamespace?: string;
  autoPersistInterval?: number;
}

interface RvfHeader {
  magic: string;
  version: number;
  dimensions: number;
  metric: string;
  quantization: string;
  entryCount: number;
  createdAt: number;
  updatedAt: number;
}

const MAGIC = 'RVF\0';
const VERSION = 1;
const DEFAULT_DIMENSIONS = 1536;
const DEFAULT_M = 16;
const DEFAULT_EF_CONSTRUCTION = 200;
const DEFAULT_MAX_ELEMENTS = 100000;
const DEFAULT_PERSIST_INTERVAL = 30000;

/**
 * Decode an `RVF\0` snapshot: magic, u32 header length, JSON header, then
 * u32-length-prefixed JSON entries. Entries are read up to the end of the
 * data rather than trusting the header's count, so a damaged header or entry
 * costs only itself. Anything that is not a clean read is listed in problems.
 */
function decodeRvfSnapshot(raw: Buffer): { entries: MemoryEntry[]; problems: string[] } {
  const entries: MemoryEntry[] = [];
  const problems: string[] = [];
  if (raw.length < 8 || raw.subarray(0, 4).toString('latin1') !== MAGIC) {
    problems.push('the file is not an RVF snapshot');
    return { entries, problems };
  }
  const headerLen = raw.readUInt32LE(4);
  if (headerLen > 10 * 1024 * 1024 || 8 + headerLen > raw.length) {
    problems.push('the header length is invalid, so no entry could be located');
    return { entries, problems };
  }
  let header: Partial<RvfHeader> | null = null;
  try { header = JSON.parse(raw.subarray(8, 8 + headerLen).toString('utf-8')); } catch { /* reported below */ }
  const count = typeof header?.entryCount === 'number' ? header.entryCount : null;
  if (count === null) problems.push('the header is damaged');

  let damaged = 0;
  let offset = 8 + headerLen;
  while (offset < raw.length) {
    const entryLen = offset + 4 <= raw.length ? raw.readUInt32LE(offset) : -1;
    if (entryLen < 0 || offset + 4 + entryLen > raw.length) {
      problems.push('the file ends inside an entry (truncated)');
      break;
    }
    offset += 4;
    try {
      const parsed = JSON.parse(raw.subarray(offset, offset + entryLen).toString('utf-8'));
      if (!parsed || typeof parsed.id !== 'string' || typeof parsed.key !== 'string') throw new Error('not an entry');
      if (parsed.embedding) parsed.embedding = new Float32Array(parsed.embedding);
      entries.push(parsed as MemoryEntry);
    } catch {
      damaged++;
    }
    offset += entryLen;
  }
  if (damaged > 0) problems.push(`${damaged} damaged ${damaged === 1 ? 'entry was' : 'entries were'} skipped`);
  if (count !== null && count !== entries.length + damaged && !problems.some(p => p.includes('truncated'))) {
    problems.push(`the header lists ${count} entries but the file holds ${entries.length + damaged}`);
  }
  return { entries, problems };
}

/** Copy a snapshot that did not load cleanly to `<file>.corrupt-<time>[-n]`; never overwrites a copy. */
async function preserveDamagedFile(file: string, raw: Buffer): Promise<string> {
  const base = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  for (let n = 0; ; n++) {
    const target = n === 0 ? base : `${base}-${n}`;
    try {
      await writeFile(target, raw, { flag: 'wx' });
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST' && n < 100) continue;
      throw new Error(
        `[RvfBackend] ${file} did not load cleanly and could not be copied aside ` +
        `(${(err as Error).message}); refusing to open it, so the next save does not replace it.`,
      );
    }
  }
}

/**
 * Pure-TS RVF backend: entries live in memory and persist to a single
 * `RVF\0` snapshot file at `databasePath`, with `RvfVectorIndex` (the canonical HNSWIndex) for search.
 *
 * There is deliberately no `@ruvector/rvf` native path (#4279). The SDK is a
 * vector index (u64 ids, `{id, distance}` results, no payloads), so it cannot
 * hold `MemoryEntry` records, and a native store opened at `databasePath`
 * would compete with the snapshot for the same file.
 */
/**
 * The attribute filters of a MemoryQuery (everything except the query type,
 * embedding and paging). `ignoreExpiry` keeps search() behaviour, which has
 * never dropped expired entries.
 */
function matchesQuery(e: MemoryEntry, q: Partial<MemoryQuery>, now: number, ignoreExpiry = false): boolean {
  if (q.namespace && e.namespace !== q.namespace) return false;
  if (q.key && e.key !== q.key) return false;
  if (q.keyPrefix && !e.key.startsWith(q.keyPrefix)) return false;
  if (q.tags?.length && !q.tags.every(t => e.tags.includes(t))) return false;
  if (q.memoryType && e.type !== q.memoryType) return false;
  if (q.accessLevel && e.accessLevel !== q.accessLevel) return false;
  if (q.ownerId && e.ownerId !== q.ownerId) return false;
  if (q.createdAfter && !(e.createdAt > q.createdAfter)) return false;
  if (q.createdBefore && !(e.createdAt < q.createdBefore)) return false;
  if (q.updatedAfter && !(e.updatedAt > q.updatedAfter)) return false;
  if (q.updatedBefore && !(e.updatedAt < q.updatedBefore)) return false;
  if (!ignoreExpiry && !q.includeExpired && e.expiresAt && e.expiresAt <= now) return false;
  return true;
}

export class RvfBackend implements IMemoryBackend {
  private entries = new Map<string, MemoryEntry>();
  private keyIndex = new Map<string, string>();
  private hnswIndex: RvfVectorIndex | null = null;
  private config: Required<RvfBackendConfig>;
  private initialized = false;
  private dirty = false;
  private persisting = false;
  private persistTimer: ReturnType<typeof setInterval> | null = null;
  private queryTimes: number[] = [];
  private searchTimes: number[] = [];

  constructor(config: RvfBackendConfig) {
    const dimensions = config.dimensions ?? DEFAULT_DIMENSIONS;
    if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 10000) {
      throw new Error(`Invalid dimensions: ${dimensions}. Must be an integer between 1 and 10000.`);
    }
    this.config = {
      databasePath: config.databasePath,
      dimensions,
      metric: config.metric ?? 'cosine',
      quantization: config.quantization ?? 'fp32',
      hnswM: config.hnswM ?? DEFAULT_M,
      hnswEfConstruction: config.hnswEfConstruction ?? DEFAULT_EF_CONSTRUCTION,
      maxElements: config.maxElements ?? DEFAULT_MAX_ELEMENTS,
      verbose: config.verbose ?? false,
      defaultNamespace: config.defaultNamespace ?? 'default',
      autoPersistInterval: config.autoPersistInterval ?? DEFAULT_PERSIST_INTERVAL,
    };
    validatePath(this.config.databasePath);
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    this.hnswIndex = new RvfVectorIndex(
      this.config.dimensions,
      this.config.hnswM,
      this.config.hnswEfConstruction,
      this.config.metric,
    );
    await this.loadFromDisk();

    if (this.config.autoPersistInterval > 0 && this.config.databasePath !== ':memory:') {
      this.persistTimer = setInterval(() => {
        if (this.dirty && !this.persisting) this.persistToDisk().catch(() => {});
      }, this.config.autoPersistInterval);
      if (this.persistTimer.unref) this.persistTimer.unref();
    }

    this.initialized = true;
    if (this.config.verbose) {
      console.log(`[RvfBackend] Initialized, ${this.entries.size} entries loaded`);
    }
  }

  async shutdown(): Promise<void> {
    if (!this.initialized) return;

    if (this.persistTimer) {
      clearInterval(this.persistTimer);
      this.persistTimer = null;
    }

    if (this.dirty) {
      await this.persistToDisk();
    }

    this.entries.clear();
    this.keyIndex.clear();
    this.hnswIndex = null;
    this.initialized = false;
  }

  async store(entry: MemoryEntry): Promise<void> {
    const ns = entry.namespace || this.config.defaultNamespace;
    const e = ns !== entry.namespace ? { ...entry, namespace: ns } : entry;
    this.entries.set(e.id, e);
    this.keyIndex.set(this.compositeKey(e.namespace, e.key), e.id);
    if (this.hnswIndex) {
      // Upsert: add() replaces any previous vector for this id; an entry
      // re-stored without an embedding must not keep its old one searchable.
      if (e.embedding) await this.hnswIndex.add(e.id, e.embedding);
      else await this.hnswIndex.remove(e.id);
    }
    this.dirty = true;
  }

  async get(id: string): Promise<MemoryEntry | null> {
    const entry = this.entries.get(id);
    if (!entry) return null;
    entry.accessCount++;
    entry.lastAccessedAt = Date.now();
    return entry;
  }

  async getByKey(namespace: string, key: string): Promise<MemoryEntry | null> {
    const id = this.keyIndex.get(this.compositeKey(namespace, key));
    if (!id) return null;
    return this.get(id);
  }

  async update(id: string, updateData: MemoryEntryUpdate): Promise<MemoryEntry | null> {
    const entry = this.entries.get(id);
    if (!entry) return null;

    const updated: MemoryEntry = {
      ...entry,
      ...updateData,
      updatedAt: Date.now(),
      version: entry.version + 1,
    };
    this.entries.set(id, updated);
    // MemoryEntryUpdate has no `embedding`, but untyped callers can pass one;
    // keep the index in step with the stored entry either way.
    if (this.hnswIndex && updated.embedding !== entry.embedding) {
      if (updated.embedding) await this.hnswIndex.add(id, updated.embedding);
      else await this.hnswIndex.remove(id);
    }
    this.dirty = true;
    return updated;
  }

  async delete(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    this.keyIndex.delete(this.compositeKey(entry.namespace, entry.key));
    if (this.hnswIndex) await this.hnswIndex.remove(id);
    this.dirty = true;
    return true;
  }

  async query(q: MemoryQuery): Promise<MemoryEntry[]> {
    const start = performance.now();
    const now = Date.now();
    let results = Array.from(this.entries.values()).filter(e => matchesQuery(e, q, now));
    const offset = q.offset ?? 0;

    if (q.type === 'semantic' && q.embedding && this.hnswIndex) {
      // Rank the filtered candidates by similarity. Intersecting a fixed
      // top-`limit` with the filter (the old behaviour) returned fewer than
      // `limit` hits whenever the filter was selective.
      const allowed = new Set(results.map(e => e.id));
      const hits = await this.filteredVectorSearch(q.embedding, offset + q.limit, q.threshold, allowed);
      results = hits.map(h => h.entry);
    }

    results = results.slice(offset, offset + q.limit);

    this.recordTiming(this.queryTimes, start);
    return results;
  }

  async search(embedding: Float32Array, options: SearchOptions): Promise<SearchResult[]> {
    const start = performance.now();
    let results: SearchResult[];

    if (this.hnswIndex) {
      let allowed: Set<string> | null = null;
      if (options.filters) {
        const f = options.filters;
        allowed = new Set();
        for (const e of this.entries.values()) {
          if (matchesQuery(e, f, 0, true)) allowed.add(e.id);
        }
      }
      results = await this.filteredVectorSearch(embedding, options.k, options.threshold, allowed);
    } else {
      results = this.bruteForceSearch(embedding, options);
    }

    this.recordTiming(this.searchTimes, start);
    return results;
  }

  async bulkInsert(entries: MemoryEntry[]): Promise<void> {
    for (const entry of entries) {
      this.entries.set(entry.id, entry);
      this.keyIndex.set(this.compositeKey(entry.namespace, entry.key), entry.id);
      if (entry.embedding && this.hnswIndex) await this.hnswIndex.add(entry.id, entry.embedding);
    }
    this.dirty = true;
  }

  async bulkDelete(ids: string[]): Promise<number> {
    let count = 0;
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry) {
        this.entries.delete(id);
        this.keyIndex.delete(this.compositeKey(entry.namespace, entry.key));
        if (this.hnswIndex) await this.hnswIndex.remove(id);
        count++;
      }
    }
    this.dirty = true;
    return count;
  }

  async count(namespace?: string): Promise<number> {
    if (!namespace) return this.entries.size;
    let c = 0;
    for (const entry of this.entries.values()) {
      if (entry.namespace === namespace) c++;
    }
    return c;
  }

  async listNamespaces(): Promise<string[]> {
    const ns = new Set<string>();
    for (const entry of this.entries.values()) ns.add(entry.namespace);
    return Array.from(ns);
  }

  async clearNamespace(namespace: string): Promise<number> {
    const toDelete: string[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.namespace === namespace) toDelete.push(id);
    }
    for (const id of toDelete) {
      const entry = this.entries.get(id)!;
      this.entries.delete(id);
      this.keyIndex.delete(this.compositeKey(entry.namespace, entry.key));
      if (this.hnswIndex) await this.hnswIndex.remove(id);
    }
    if (toDelete.length > 0) this.dirty = true;
    return toDelete.length;
  }

  async getStats(): Promise<BackendStats> {
    const entriesByNamespace: Record<string, number> = {};
    const entriesByType: Record<string, number> = {};
    let memoryUsage = 0;

    for (const entry of this.entries.values()) {
      entriesByNamespace[entry.namespace] = (entriesByNamespace[entry.namespace] ?? 0) + 1;
      entriesByType[entry.type] = (entriesByType[entry.type] ?? 0) + 1;
      memoryUsage += entry.content.length * 2;
      if (entry.embedding) memoryUsage += entry.embedding.byteLength;
    }

    const avgQuery = this.avg(this.queryTimes);
    const avgSearch = this.avg(this.searchTimes);

    return {
      totalEntries: this.entries.size,
      entriesByNamespace,
      entriesByType: entriesByType as Record<MemoryType, number>,
      memoryUsage,
      hnswStats: this.hnswIndex ? {
        vectorCount: this.hnswIndex.size,
        memoryUsage: this.hnswIndex.size * this.config.dimensions * 4,
        avgSearchTime: avgSearch,
        buildTime: 0,
      } : undefined,
      avgQueryTime: avgQuery,
      avgSearchTime: avgSearch,
    };
  }

  async healthCheck(): Promise<HealthCheckResult> {
    const issues: string[] = [];
    const recommendations: string[] = [];

    if (!this.initialized) issues.push('Backend not initialized');

    const status = issues.length === 0
      ? 'healthy'
      : issues.some(i => i.includes('not initialized')) ? 'unhealthy' : 'degraded';

    return {
      status,
      components: {
        storage: { status: this.initialized ? 'healthy' : 'unhealthy', latency: 0 },
        index: { status: this.hnswIndex ? 'healthy' : 'degraded', latency: 0 },
        cache: { status: 'healthy', latency: 0 },
      },
      timestamp: Date.now(),
      issues,
      recommendations,
    };
  }

  private compositeKey(namespace: string, key: string): string {
    return `${namespace}\0${key}`;
  }

  /**
   * Top-`k` by similarity among `allowed` ids (all entries when null).
   * Small candidate sets are scored exactly. Otherwise the HNSW fetch grows
   * (k*2, then x4) until `k` allowed hits are found or the index is
   * exhausted, so a selective filter no longer truncates the result.
   */
  private async filteredVectorSearch(
    embedding: Float32Array,
    k: number,
    threshold: number | undefined,
    allowed: Set<string> | null,
  ): Promise<SearchResult[]> {
    if (k <= 0 || !this.hnswIndex) return [];
    if (allowed && allowed.size <= Math.max(EXACT_SEARCH_MAX, k * 8)) {
      const exact: SearchResult[] = [];
      for (const r of this.hnswIndex.exactAmong(embedding, allowed, k, threshold)) {
        const entry = this.entries.get(r.id);
        if (entry) exact.push({ entry, score: r.score, distance: 1 - r.score });
      }
      return exact;
    }
    const total = this.hnswIndex.size;
    let fetch = Math.min(total, k * 2);
    for (;;) {
      const raw = await this.hnswIndex.search(embedding, fetch, threshold);
      const hits: SearchResult[] = [];
      for (const r of raw) {
        if (allowed && !allowed.has(r.id)) continue;
        const entry = this.entries.get(r.id);
        if (!entry) continue;
        hits.push({ entry, score: r.score, distance: 1 - r.score });
        if (hits.length === k) break;
      }
      if (hits.length >= k || fetch >= total || raw.length < fetch) return hits;
      fetch = Math.min(total, fetch * 4);
    }
  }

  private bruteForceSearch(embedding: Float32Array, options: SearchOptions): SearchResult[] {
    const results: SearchResult[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.embedding) continue;
      const score = cosineSimilarity(embedding, entry.embedding);
      if (options.threshold && score < options.threshold) continue;
      if (options.filters && !matchesQuery(entry, options.filters, 0, true)) continue;
      results.push({ entry, score, distance: 1 - score });
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, options.k);
  }

  private recordTiming(arr: number[], start: number): void {
    arr.push(performance.now() - start);
    if (arr.length > 100) arr.shift();
  }

  private avg(arr: number[]): number {
    return arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  }

  /**
   * Load the snapshot. The next persist replaces the file with what is in
   * memory, so anything not loaded here would be lost for good: a damaged
   * entry is skipped (the others are still read), the original bytes are
   * copied aside before they can be replaced, and a file that cannot be read
   * or copied makes initialize() fail rather than open as an empty store.
   */
  private async loadFromDisk(): Promise<void> {
    const file = this.config.databasePath;
    if (file === ':memory:' || !existsSync(file)) return;

    const raw = await readFile(file);
    if (raw.length === 0) return;

    const { entries, problems } = decodeRvfSnapshot(raw);
    if (problems.length > 0) {
      const copy = await preserveDamagedFile(file, raw);
      console.warn(
        `[RvfBackend] ${file}: ${problems.join('; ')}. Loaded ${entries.length} ` +
        `entr${entries.length === 1 ? 'y' : 'ies'}; the original file was copied to ${copy}.`,
      );
    }

    for (const entry of entries) {
      this.entries.set(entry.id, entry);
      this.keyIndex.set(this.compositeKey(entry.namespace, entry.key), entry.id);
      if (entry.embedding && this.hnswIndex) await this.hnswIndex.add(entry.id, entry.embedding);
    }
    // With the original copied aside, rewrite the live file from what was
    // recovered so the next open is clean. A file nothing was read from (not
    // RVF at all) is left as it is until something is stored.
    if (problems.length > 0 && entries.length > 0) this.dirty = true;
  }

  private persistQueue: Promise<void> = Promise.resolve();

  private async persistToDisk(): Promise<void> {
    if (this.config.databasePath === ':memory:') return;
    // Queue writes so concurrent callers wait instead of silently dropping
    this.persistQueue = this.persistQueue.then(() => this.doPersist()).catch(() => {});
    return this.persistQueue;
  }

  private async doPersist(): Promise<void> {
    if (!this.dirty) return;
    if (this.persisting) return;
    this.persisting = true;

    try {
    const dir = dirname(this.config.databasePath);
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });

    const entries = Array.from(this.entries.values());

    // Compute min createdAt without spread operator (avoids stack overflow for large arrays)
    let minCreatedAt = Date.now();
    for (const e of entries) {
      if (e.createdAt < minCreatedAt) minCreatedAt = e.createdAt;
    }

    const header: RvfHeader = {
      magic: MAGIC,
      version: VERSION,
      dimensions: this.config.dimensions,
      metric: this.config.metric,
      quantization: this.config.quantization,
      entryCount: entries.length,
      createdAt: entries.length > 0 ? minCreatedAt : Date.now(),
      updatedAt: Date.now(),
    };

    const headerBuf = Buffer.from(JSON.stringify(header), 'utf-8');
    const entryBuffers: Buffer[] = [];

    for (const entry of entries) {
      const serialized = {
        ...entry,
        embedding: entry.embedding ? Array.from(entry.embedding) : undefined,
      };
      const buf = Buffer.from(JSON.stringify(serialized), 'utf-8');
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32LE(buf.length, 0);
      entryBuffers.push(lenBuf, buf);
    }

    const magicBuf = Buffer.from([0x52, 0x56, 0x46, 0x00]);
    const headerLenBuf = Buffer.alloc(4);
    headerLenBuf.writeUInt32LE(headerBuf.length, 0);

    const output = Buffer.concat([magicBuf, headerLenBuf, headerBuf, ...entryBuffers]);

    // Atomic write: write to temp file then rename (crash-safe)
    const tmpPath = this.config.databasePath + '.tmp';
    await writeFile(tmpPath, output);
    await rename(tmpPath, this.config.databasePath);
    this.dirty = false;
    } finally {
      this.persisting = false;
    }
  }
}
