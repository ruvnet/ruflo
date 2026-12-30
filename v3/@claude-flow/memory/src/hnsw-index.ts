/**
 * V3 HNSW Vector Index
 *
 * High-performance Hierarchical Navigable Small World (HNSW) index for
 * 150x-12,500x faster vector similarity search compared to brute force.
 *
 * OPTIMIZATIONS:
 * - BinaryMinHeap/BinaryMaxHeap for O(log n) operations (vs O(n log n) Array.sort)
 * - Pre-normalized vectors for O(1) cosine similarity (no sqrt needed)
 * - Bounded max-heap for efficient top-k tracking
 *
 * @module v3/memory/hnsw-index
 */

import { EventEmitter } from 'node:events';
import {
  DistanceMetric,
  HNSWConfig,
  HNSWStats,
  QuantizationConfig,
  SearchResult,
  MemoryEntry,
  MemoryEvent,
  MemoryEventHandler,
} from './types.js';

/**
 * Binary Min Heap for O(log n) priority queue operations
 * Used for candidate selection in HNSW search
 */
class BinaryMinHeap<T> {
  private heap: Array<{ item: T; priority: number }> = [];

  get size(): number {
    return this.heap.length;
  }

  insert(item: T, priority: number): void {
    this.heap.push({ item, priority });
    this.bubbleUp(this.heap.length - 1);
  }

  extractMin(): T | undefined {
    if (this.heap.length === 0) return undefined;
    const min = this.heap[0].item;
    const last = this.heap.pop()!;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.bubbleDown(0);
    }
    return min;
  }

  peek(): T | undefined {
    return this.heap[0]?.item;
  }

  peekPriority(): number | undefined {
    return this.heap[0]?.priority;
  }

  isEmpty(): boolean {
    return this.heap.length === 0;
  }

  toArray(): T[] {
    return this.heap
      .slice()
      .sort((a, b) => a.priority - b.priority)
      .map((entry) => entry.item);
  }

  private bubbleUp(index: number): void {
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.heap[parent].priority <= this.heap[index].priority) break;
      [this.heap[parent], this.heap[index]] = [this.heap[index], this.heap[parent]];
      index = parent;
    }
  }

  private bubbleDown(index: number): void {
    const length = this.heap.length;
    while (true) {
      let smallest = index;
      const left = 2 * index + 1;
      const right = 2 * index + 2;
      if (left < length && this.heap[left].priority < this.heap[smallest].priority) {
        smallest = left;
      }
      if (right < length && this.heap[right].priority < this.heap[smallest].priority) {
        smallest = right;
      }
      if (smallest === index) break;
      [this.heap[smallest], this.heap[index]] = [this.heap[index], this.heap[smallest]];
      index = smallest;
    }
  }
}

/**
 * Binary Max Heap for bounded top-k tracking
 * Keeps track of k smallest elements by evicting largest when full
 */
class BinaryMaxHeap<T> {
  private heap: Array<{ item: T; priority: number }> = [];
  private maxSize: number;

  constructor(maxSize: number = Infinity) {
    this.maxSize = maxSize;
  }

  get size(): number {
    return this.heap.length;
  }

  insert(item: T, priority: number): boolean {
    // If at capacity and new item is worse than worst, reject
    if (this.heap.length >= this.maxSize && priority >= this.heap[0]?.priority) {
      return false;
    }

    if (this.heap.length >= this.maxSize) {
      // Replace max element
      this.heap[0] = { item, priority };
      this.bubbleDown(0);
    } else {
      this.heap.push({ item, priority });
      this.bubbleUp(this.heap.length - 1);
    }
    return true;
  }

  peekMax(): T | undefined {
    return this.heap[0]?.item;
  }

  peekMaxPriority(): number {
    return this.heap[0]?.priority ?? Infinity;
  }

  extractMax(): T | undefined {
    if (this.heap.length === 0) return undefined;
    const max = this.heap[0].item;
    const last = this.heap.pop()!;
    if (this.heap.length > 0) {
      this.heap[0] = last;
      this.bubbleDown(0);
    }
    return max;
  }

  isEmpty(): boolean {
    return this.heap.length === 0;
  }

  toSortedArray(): Array<{ item: T; priority: number }> {
    return this.heap.slice().sort((a, b) => a.priority - b.priority);
  }

  private bubbleUp(index: number): void {
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.heap[parent].priority >= this.heap[index].priority) break;
      [this.heap[parent], this.heap[index]] = [this.heap[index], this.heap[parent]];
      index = parent;
    }
  }

  private bubbleDown(index: number): void {
    const length = this.heap.length;
    while (true) {
      let largest = index;
      const left = 2 * index + 1;
      const right = 2 * index + 2;
      if (left < length && this.heap[left].priority > this.heap[largest].priority) {
        largest = left;
      }
      if (right < length && this.heap[right].priority > this.heap[largest].priority) {
        largest = right;
      }
      if (largest === index) break;
      [this.heap[largest], this.heap[index]] = [this.heap[index], this.heap[largest]];
      index = largest;
    }
  }
}

/**
 * Internal node structure for HNSW graph
 */
interface HNSWNode {
  /** Node ID (memory entry ID) */
  id: string;

  /** Vector embedding (original) */
  vector: Float32Array;

  /** Pre-normalized vector for O(1) cosine similarity */
  normalizedVector: Float32Array | null;

  /** Connections at each layer */
  connections: Map<number, Set<string>>;

  /** Node level (top layer this node appears in) */
  level: number;
}

/**
 * HNSW Index implementation for ultra-fast vector similarity search
 *
 * Performance characteristics:
 * - Search: O(log n) approximate nearest neighbor
 * - Insert: O(log n) amortized
 * - Memory: O(n * M * L) where M is max connections, L is layers
 */
export class HNSWIndex extends EventEmitter {
  private config: HNSWConfig;
  private nodes: Map<string, HNSWNode> = new Map();
  private entryPoint: string | null = null;
  private maxLevel: number = 0;
  private levelMult: number;
  // null => production behavior (Math.random()); set only when `config.seed`
  // is given, for reproducible benchmark/test sweeps (dream-cycle 2026-12-13
  // postmortem: an unseeded RNG inside the index made a recall regression
  // across pre-fix/post-fix runs look flaky instead of decisive).
  private rngState: number | null = null;

  // Performance tracking
  private stats: {
    searchCount: number;
    totalSearchTime: number;
    insertCount: number;
    totalInsertTime: number;
    buildStartTime: number;
  } = {
    searchCount: 0,
    totalSearchTime: 0,
    insertCount: 0,
    totalInsertTime: 0,
    buildStartTime: 0,
  };

  // Quantization support
  private quantizer: Quantizer | null = null;

  constructor(config: Partial<HNSWConfig> = {}) {
    super();
    this.config = this.mergeConfig(config);
    this.levelMult = 1 / Math.log(this.config.M);
    if (this.config.seed !== undefined) {
      // No zero-state special-casing needed: nextRandom()'s first step adds
      // a nonzero constant before any state is read, so seed=0 and seed=1
      // already diverge after one draw. An earlier `|| 1` fallback here
      // aliased seed=0 to seed=1 (both produced byte-identical sequences,
      // caught by an adversarial critic diffing seed=0 vs seed=1 output).
      this.rngState = this.config.seed | 0;
    }

    if (this.config.quantization) {
      this.quantizer = new Quantizer(this.config.quantization, this.config.dimensions);
    }
  }

  /**
   * Add a vector to the index
   */
  async addPoint(id: string, vector: Float32Array): Promise<void> {
    const startTime = performance.now();

    if (vector.length !== this.config.dimensions) {
      throw new Error(
        `Vector dimension mismatch: expected ${this.config.dimensions}, got ${vector.length}`
      );
    }

    if (this.nodes.size >= this.config.maxElements) {
      throw new Error('Index is full, cannot add more elements');
    }

    // Quantize if enabled
    const storedVector = this.quantizer
      ? this.quantizer.encode(vector)
      : vector;

    // Pre-normalize vector for O(1) cosine similarity.
    // Skipped for product quantization: storedVector holds PQ centroid
    // indices, not embedding coordinates, so normalizing it is meaningless
    // (and productQuantizeDistance() below never consults normalizedVector).
    const normalizedVector = this.config.metric === 'cosine' && !this.isProductQuantized()
      ? this.normalizeVector(storedVector)
      : null;

    // Generate random level for new node
    const level = this.getRandomLevel();

    const node: HNSWNode = {
      id,
      vector: storedVector,
      normalizedVector,
      connections: new Map(),
      level,
    };

    // Initialize connection sets for each layer
    for (let l = 0; l <= level; l++) {
      node.connections.set(l, new Set());
    }

    if (this.entryPoint === null) {
      // First node
      this.entryPoint = id;
      this.maxLevel = level;
      this.nodes.set(id, node);
    } else {
      // Insert new node into the graph
      await this.insertNode(node);
    }

    const duration = performance.now() - startTime;
    this.stats.insertCount++;
    this.stats.totalInsertTime += duration;

    this.emit('point:added', { id, level, duration });
  }

  /**
   * Search for k nearest neighbors
   */
  async search(
    query: Float32Array,
    k: number,
    ef?: number
  ): Promise<Array<{ id: string; distance: number }>> {
    const startTime = performance.now();

    if (query.length !== this.config.dimensions) {
      throw new Error(
        `Query dimension mismatch: expected ${this.config.dimensions}, got ${query.length}`
      );
    }

    if (this.entryPoint === null) {
      return [];
    }

    const searchEf = ef || Math.max(k, this.config.efConstruction);

    // Quantize query if needed
    const queryVector = this.quantizer
      ? this.quantizer.encode(query)
      : query;

    // Pre-normalize query for O(1) cosine similarity (see addPoint() for why
    // this is skipped under product quantization).
    const normalizedQuery = this.config.metric === 'cosine' && !this.isProductQuantized()
      ? this.normalizeVector(queryVector)
      : null;

    // Start from entry point and search down the layers
    let currentNode = this.entryPoint;
    let currentDist = this.distanceOptimized(
      queryVector,
      normalizedQuery,
      this.nodes.get(currentNode)!
    );

    // Search through layers from top to 1
    for (let level = this.maxLevel; level > 0; level--) {
      const layerResult = this.searchLayerOptimized(
        queryVector,
        normalizedQuery,
        currentNode,
        1,
        level
      );
      currentNode = layerResult[0]?.id || currentNode;
      currentDist = this.distanceOptimized(
        queryVector,
        normalizedQuery,
        this.nodes.get(currentNode)!
      );
    }

    // Search layer 0 with ef candidates using heap-based search
    const candidates = this.searchLayerOptimized(
      queryVector,
      normalizedQuery,
      currentNode,
      searchEf,
      0
    );

    // Return top k results (already sorted by heap)
    const results = candidates.slice(0, k);

    const duration = performance.now() - startTime;
    this.stats.searchCount++;
    this.stats.totalSearchTime += duration;

    return results;
  }

  /**
   * Search with filters applied post-retrieval.
   *
   * Over-fetches then filters. A fixed 3x over-fetch is enough when the
   * filter is unselective, but under-returns (fewer than k results, even
   * when >= k matching points exist in the index) once filter selectivity
   * drops — the same "broken connectivity under post-filtering" failure
   * class dedicated vector DBs document (e.g. Milvus's "Iterative
   * Filtering", LanceDB's `maximum_nprobes` escalation). This escalates the
   * over-fetch and retries rather than returning a short result: each retry
   * re-queries `search()` with a larger candidate pool, capped by the
   * index's actual size, until either k matches are found or there are no
   * more points left to fetch. The first attempt is identical to the prior
   * fixed-3x behavior, so unselective-filter callers see no change.
   *
   * `search()` pins its traversal breadth to a caller-supplied `ef`
   * regardless of the requested count (`searchEf = ef || ...`), so growing
   * only the over-fetch count would silently stop helping once
   * `k * overFetchFactor` exceeds a caller-pinned `ef` — the candidate set
   * search() explores is already capped there. Retries widen `ef` in
   * lockstep so escalation still has somewhere to go.
   */
  async searchWithFilters(
    query: Float32Array,
    k: number,
    filter: (id: string) => boolean,
    ef?: number
  ): Promise<Array<{ id: string; distance: number }>> {
    const maxAttempts = 4;
    let overFetchFactor = 3;
    let searchEf = ef;
    let filtered: Array<{ id: string; distance: number }> = [];

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const fetchCount = Math.min(k * overFetchFactor, this.nodes.size);
      const candidates = await this.search(query, fetchCount, searchEf);
      filtered = candidates.filter((c) => filter(c.id));

      if (filtered.length >= k || fetchCount >= this.nodes.size) {
        break;
      }
      overFetchFactor *= 4;
      if (searchEf !== undefined) {
        searchEf = Math.min(searchEf * 4, this.nodes.size);
      }
    }

    return filtered.slice(0, k);
  }

  /**
   * Remove a point from the index
   */
  async removePoint(id: string): Promise<boolean> {
    const node = this.nodes.get(id);
    if (!node) {
      return false;
    }

    // Remove all connections to this node
    for (let level = 0; level <= node.level; level++) {
      const connections = node.connections.get(level);
      if (connections) {
        for (const connectedId of connections) {
          const connectedNode = this.nodes.get(connectedId);
          if (connectedNode) {
            connectedNode.connections.get(level)?.delete(id);
          }
        }
      }
    }

    this.nodes.delete(id);

    // Update entry point if needed
    if (this.entryPoint === id) {
      if (this.nodes.size === 0) {
        this.entryPoint = null;
        this.maxLevel = 0;
      } else {
        // Find new entry point with highest level
        let newEntry: string | null = null;
        let newMaxLevel = 0;
        for (const [nodeId, n] of this.nodes) {
          if (newEntry === null || n.level > newMaxLevel) {
            newMaxLevel = n.level;
            newEntry = nodeId;
          }
        }
        this.entryPoint = newEntry;
        this.maxLevel = newMaxLevel;
      }
    }

    this.emit('point:removed', { id });
    return true;
  }

  /**
   * Rebuild the index from scratch
   */
  async rebuild(
    entries: Array<{ id: string; vector: Float32Array }>
  ): Promise<void> {
    this.stats.buildStartTime = performance.now();

    this.nodes.clear();
    this.entryPoint = null;
    this.maxLevel = 0;

    for (const entry of entries) {
      await this.addPoint(entry.id, entry.vector);
    }

    const buildTime = performance.now() - this.stats.buildStartTime;

    this.emit('index:rebuilt', {
      vectorCount: this.nodes.size,
      buildTime,
    });
  }

  /**
   * Get index statistics
   */
  getStats(): HNSWStats {
    const vectorCount = this.nodes.size;
    const avgSearchTime =
      this.stats.searchCount > 0
        ? this.stats.totalSearchTime / this.stats.searchCount
        : 0;

    // Estimate memory usage
    const bytesPerVector = this.config.dimensions * 4; // Float32 = 4 bytes
    const connectionOverhead = this.config.M * 8 * (this.maxLevel + 1); // Approximate
    const memoryUsage = vectorCount * (bytesPerVector + connectionOverhead);

    return {
      vectorCount,
      memoryUsage,
      avgSearchTime,
      buildTime: performance.now() - this.stats.buildStartTime,
      compressionRatio: this.quantizer?.getCompressionRatio() || 1.0,
    };
  }

  /**
   * Clear the index
   */
  clear(): void {
    this.nodes.clear();
    this.entryPoint = null;
    this.maxLevel = 0;
    this.stats = {
      searchCount: 0,
      totalSearchTime: 0,
      insertCount: 0,
      totalInsertTime: 0,
      buildStartTime: 0,
    };
  }

  /**
   * Check if an ID exists in the index
   */
  has(id: string): boolean {
    return this.nodes.has(id);
  }

  /**
   * Get the number of vectors in the index
   */
  get size(): number {
    return this.nodes.size;
  }

  /**
   * Read-only view of the resolved HNSW config (dimensions, M, etc.).
   * Used by {@link MemoryConsolidator.compactHnsw} to rebuild the index with
   * matching parameters.
   */
  getConfig(): Readonly<HNSWConfig> {
    return this.config;
  }

  // ===== Persistence (ADR-125 Phase 3) =====

  /**
   * Magic header for serialized HNSW snapshots.
   * Format: "HNSW" + version byte (0x01).
   */
  static readonly SERIALIZATION_MAGIC = Buffer.from([0x48, 0x4e, 0x53, 0x57, 0x02]);

  /**
   * v1 format (no quantization section) — kept readable for backward
   * compatibility. Dream Cycle 2026-10-03: v1 serialize()/deserialize()
   * dropped `config.quantization` (and trained PQ codebooks) entirely, so
   * every reload silently lost quantizer state. v1 buffers still
   * deserialize exactly as before (no quantizer restored, same pre-existing
   * behavior) rather than being rejected.
   */
  private static readonly SERIALIZATION_MAGIC_V1 = Buffer.from([0x48, 0x4e, 0x53, 0x57, 0x01]);

  private static bufMatchesMagic(buf: Buffer, magic: Buffer): boolean {
    if (buf.length < magic.length) return false;
    for (let i = 0; i < magic.length; i++) {
      if (buf[i] !== magic[i]) return false;
    }
    return true;
  }

  /**
   * Serialize the index to a binary buffer.
   *
   * Layout (all integers big-endian):
   * - 5 bytes:  magic header "HNSW" + version (0x01)
   * - 4 bytes:  dimensions (uint32)
   * - 4 bytes:  M (uint32)
   * - 4 bytes:  efConstruction (uint32)
   * - 4 bytes:  metric length (uint32) + metric utf-8 bytes
   * - 4 bytes:  maxLevel (uint32)
   * - 4 bytes:  entryPoint length (uint32) + entryPoint utf-8 bytes (0 = null)
   * - 4 bytes:  node count (uint32)
   * - per node:
   *   - 4 bytes id length + id utf-8 bytes
   *   - 4 bytes level
   *   - 4 bytes vector length (in floats) + vector bytes (Float32, little-endian native)
   *   - 1 byte  hasNormalized (0/1)
   *   - if hasNormalized: 4 bytes normalized length + normalized bytes
   *   - 4 bytes connection-level count
   *   - per level:
   *     - 4 bytes layer index
   *     - 4 bytes neighbor count
   *     - per neighbor: 4 bytes id length + id utf-8 bytes
   */
  serialize(): Buffer {
    const chunks: Buffer[] = [];
    chunks.push(HNSWIndex.SERIALIZATION_MAGIC);

    // Config header
    const header = Buffer.alloc(16);
    header.writeUInt32BE(this.config.dimensions, 0);
    header.writeUInt32BE(this.config.M, 4);
    header.writeUInt32BE(this.config.efConstruction, 8);
    header.writeUInt32BE(this.maxLevel, 12);
    chunks.push(header);

    chunks.push(this.encodeLengthPrefixedString(this.config.metric));
    chunks.push(this.encodeLengthPrefixedString(this.entryPoint ?? ''));

    // Quantization section (v2 — Dream Cycle 2026-10-03). Persists the
    // quantization config and, for trained product quantization, the
    // learned codebooks, so distance dispatch (isProductQuantized()) is
    // restored correctly on reload instead of silently falling back to
    // generic cosine/euclidean on raw PQ centroid indices.
    if (this.config.quantization) {
      chunks.push(Buffer.from([1]));
      chunks.push(this.encodeLengthPrefixedString(this.config.quantization.type));
      const qmeta = Buffer.alloc(12);
      qmeta.writeUInt32BE(this.config.quantization.bits ?? 0, 0);
      qmeta.writeUInt32BE(this.config.quantization.subquantizers ?? 0, 4);
      qmeta.writeUInt32BE(this.config.quantization.codebookSize ?? 0, 8);
      chunks.push(qmeta);

      const codebooks = this.quantizer?.exportCodebooks() ?? null;
      if (codebooks) {
        chunks.push(Buffer.from([1]));
        chunks.push(this.encodeLengthPrefixedString(JSON.stringify(codebooks)));
      } else {
        chunks.push(Buffer.from([0]));
      }
    } else {
      chunks.push(Buffer.from([0]));
    }

    const nodeCountBuf = Buffer.alloc(4);
    nodeCountBuf.writeUInt32BE(this.nodes.size, 0);
    chunks.push(nodeCountBuf);

    for (const [id, node] of this.nodes) {
      chunks.push(this.encodeLengthPrefixedString(id));

      const meta = Buffer.alloc(4);
      meta.writeUInt32BE(node.level, 0);
      chunks.push(meta);

      chunks.push(this.encodeFloat32Array(node.vector));

      if (node.normalizedVector) {
        chunks.push(Buffer.from([1]));
        chunks.push(this.encodeFloat32Array(node.normalizedVector));
      } else {
        chunks.push(Buffer.from([0]));
      }

      const levels = [...node.connections.entries()];
      const lvlCountBuf = Buffer.alloc(4);
      lvlCountBuf.writeUInt32BE(levels.length, 0);
      chunks.push(lvlCountBuf);

      for (const [layer, neighbors] of levels) {
        const layerBuf = Buffer.alloc(8);
        layerBuf.writeUInt32BE(layer, 0);
        layerBuf.writeUInt32BE(neighbors.size, 4);
        chunks.push(layerBuf);
        for (const neighborId of neighbors) {
          chunks.push(this.encodeLengthPrefixedString(neighborId));
        }
      }
    }

    return Buffer.concat(chunks);
  }

  /**
   * Deserialize an HNSW index from a buffer produced by {@link serialize}.
   *
   * Throws on magic-header mismatch, version mismatch, or truncated input.
   */
  static deserialize(buf: Buffer): HNSWIndex {
    if (buf.length < HNSWIndex.SERIALIZATION_MAGIC.length) {
      throw new Error('HNSWIndex.deserialize: buffer too short for magic header');
    }
    const isV2 = HNSWIndex.bufMatchesMagic(buf, HNSWIndex.SERIALIZATION_MAGIC);
    const isV1 = !isV2 && HNSWIndex.bufMatchesMagic(buf, HNSWIndex.SERIALIZATION_MAGIC_V1);
    if (!isV2 && !isV1) {
      for (let i = 0; i < HNSWIndex.SERIALIZATION_MAGIC.length; i++) {
        if (buf[i] !== HNSWIndex.SERIALIZATION_MAGIC[i]) {
          throw new Error(
            `HNSWIndex.deserialize: magic header mismatch at byte ${i} (got 0x${buf[i].toString(16)}, expected 0x${HNSWIndex.SERIALIZATION_MAGIC[i].toString(16)})`
          );
        }
      }
    }

    let offset = HNSWIndex.SERIALIZATION_MAGIC.length;

    const dimensions = buf.readUInt32BE(offset); offset += 4;
    const M = buf.readUInt32BE(offset); offset += 4;
    const efConstruction = buf.readUInt32BE(offset); offset += 4;
    const maxLevel = buf.readUInt32BE(offset); offset += 4;

    const metricRead = readLengthPrefixedString(buf, offset);
    offset = metricRead.offset;
    const metric = metricRead.value as DistanceMetric;

    const entryRead = readLengthPrefixedString(buf, offset);
    offset = entryRead.offset;
    const entryPoint = entryRead.value === '' ? null : entryRead.value;

    // Quantization section (v2 only — absent/skipped for v1 buffers, which
    // restore with no quantizer, matching their pre-existing behavior).
    let quantization: QuantizationConfig | undefined;
    let restoredCodebooks: unknown = null;
    if (isV2) {
      const hasQuantization = buf[offset]; offset += 1;
      if (hasQuantization) {
        const typeRead = readLengthPrefixedString(buf, offset);
        offset = typeRead.offset;
        const bits = buf.readUInt32BE(offset); offset += 4;
        const subquantizers = buf.readUInt32BE(offset); offset += 4;
        const codebookSize = buf.readUInt32BE(offset); offset += 4;
        quantization = {
          type: typeRead.value as QuantizationConfig['type'],
          ...(bits ? { bits: bits as 4 | 8 | 16 } : {}),
          ...(subquantizers ? { subquantizers } : {}),
          ...(codebookSize ? { codebookSize } : {}),
        };

        const hasCodebooks = buf[offset]; offset += 1;
        if (hasCodebooks) {
          const cbRead = readLengthPrefixedString(buf, offset);
          offset = cbRead.offset;
          try {
            restoredCodebooks = JSON.parse(cbRead.value);
          } catch {
            restoredCodebooks = null; // corrupt JSON -> leave quantizer untrained, don't throw
          }
        }
      }
    }

    const nodeCount = buf.readUInt32BE(offset); offset += 4;

    const index = new HNSWIndex({
      dimensions,
      M,
      efConstruction,
      metric,
      quantization,
    });
    index.maxLevel = maxLevel;
    index.entryPoint = entryPoint;
    if (restoredCodebooks && index.quantizer) {
      index.quantizer.importCodebooks(restoredCodebooks);
    }

    for (let n = 0; n < nodeCount; n++) {
      const idRead = readLengthPrefixedString(buf, offset);
      offset = idRead.offset;
      const id = idRead.value;

      const level = buf.readUInt32BE(offset); offset += 4;

      const vecRead = readFloat32Array(buf, offset);
      offset = vecRead.offset;
      const vector = vecRead.value;

      const hasNormalized = buf[offset]; offset += 1;
      let normalizedVector: Float32Array | null = null;
      if (hasNormalized) {
        const normRead = readFloat32Array(buf, offset);
        offset = normRead.offset;
        normalizedVector = normRead.value;
      }

      const lvlCount = buf.readUInt32BE(offset); offset += 4;
      const connections = new Map<number, Set<string>>();
      for (let l = 0; l < lvlCount; l++) {
        const layer = buf.readUInt32BE(offset); offset += 4;
        const neighborCount = buf.readUInt32BE(offset); offset += 4;
        const neighbors = new Set<string>();
        for (let k = 0; k < neighborCount; k++) {
          const neighborRead = readLengthPrefixedString(buf, offset);
          offset = neighborRead.offset;
          neighbors.add(neighborRead.value);
        }
        connections.set(layer, neighbors);
      }

      index.nodes.set(id, {
        id,
        vector,
        normalizedVector,
        connections,
        level,
      });
    }

    return index;
  }

  private encodeLengthPrefixedString(s: string): Buffer {
    const strBuf = Buffer.from(s, 'utf-8');
    const out = Buffer.alloc(4 + strBuf.length);
    out.writeUInt32BE(strBuf.length, 0);
    strBuf.copy(out, 4);
    return out;
  }

  private encodeFloat32Array(arr: Float32Array): Buffer {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(arr.length, 0);
    const dataBuf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    return Buffer.concat([lenBuf, dataBuf]);
  }

  /**
   * Remove a point from the index — alias for {@link removePoint}.
   *
   * Added by ADR-125 Phase 4 so {@link MemoryConsolidator} has a stable
   * synchronous-shaped API to call. Internally delegates to {@link removePoint}.
   */
  async remove(id: string): Promise<boolean> {
    return this.removePoint(id);
  }

  // ===== Private Methods =====

  private mergeConfig(config: Partial<HNSWConfig>): HNSWConfig {
    return {
      dimensions: config.dimensions || 1536, // OpenAI embedding size
      M: config.M || 16,
      efConstruction: config.efConstruction || 200,
      maxElements: config.maxElements || 1000000,
      metric: config.metric || 'cosine',
      quantization: config.quantization,
      seed: config.seed,
    };
  }

  /** mulberry32 — only used when `config.seed` is set (see `rngState`). */
  private nextRandom(): number {
    if (this.rngState === null) {
      return Math.random();
    }
    this.rngState = (this.rngState + 0x6d2b79f5) | 0;
    let t = this.rngState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /**
   * Malkov & Yashunin (2018) §4.1 level-assignment formula:
   * level = floor(-ln(U) * mL), where mL = 1/ln(M) is `this.levelMult`,
   * already computed in the constructor from the configured `M` but
   * previously never read here. The old fixed-p=0.5 coin-flip loop is
   * mathematically equivalent to this formula with a hardcoded mL=1/ln(2)
   * — i.e. it always behaved as if M were 2, regardless of the configured
   * M (at the production M=16 default, ~4x the intended mean level).
   * `1 - U` keeps the sample in (0, 1] so `Math.log()` never sees 0.
   *
   * Dream-cycle 2026-12-13 found this same fix regresses real recall@10
   * when paired with the old naive-M-closest `selectNeighbors()` — the
   * bug's accidentally-flat M=2-shaped graphs navigated better than
   * correctly-tall M=16 graphs under that selection rule. This reapplies
   * the fix only together with the diversification-aware heuristic below
   * (`selectByHeuristic`), per that postmortem's own recommendation.
   */
  private getRandomLevel(): number {
    const level = Math.floor(-Math.log(1 - this.nextRandom()) * this.levelMult);
    return Math.min(level, 16);
  }

  private async insertNode(node: HNSWNode): Promise<void> {
    const query = node.vector;
    const normalizedQuery = node.normalizedVector;
    let currentNode = this.entryPoint!;
    let currentDist = this.distanceOptimized(
      query,
      normalizedQuery,
      this.nodes.get(currentNode)!
    );

    // Find entry point for the node's level
    for (let level = this.maxLevel; level > node.level; level--) {
      const result = this.searchLayerOptimized(query, normalizedQuery, currentNode, 1, level);
      if (result.length > 0 && result[0].distance < currentDist) {
        currentNode = result[0].id;
        currentDist = result[0].distance;
      }
    }

    // Insert at each level from node.level down to 0
    for (let level = Math.min(node.level, this.maxLevel); level >= 0; level--) {
      const neighbors = this.searchLayerOptimized(
        query,
        normalizedQuery,
        currentNode,
        this.config.efConstruction,
        level
      );

      // Select M best neighbors
      const selectedNeighbors = this.selectNeighbors(
        node.id,
        query,
        neighbors,
        this.config.M
      );

      // Add connections
      for (const neighbor of selectedNeighbors) {
        node.connections.get(level)!.add(neighbor.id);
        this.nodes.get(neighbor.id)?.connections.get(level)?.add(node.id);

        // Prune connections if over limit
        const neighborNode = this.nodes.get(neighbor.id);
        if (neighborNode) {
          const neighborConns = neighborNode.connections.get(level)!;
          if (neighborConns.size > this.config.M * 2) {
            this.pruneConnections(neighborNode, level, this.config.M);
          }
        }
      }

      if (neighbors.length > 0) {
        currentNode = neighbors[0].id;
      }
    }

    this.nodes.set(node.id, node);

    // Update max level if needed
    if (node.level > this.maxLevel) {
      this.maxLevel = node.level;
      this.entryPoint = node.id;
    }
  }

  private async searchLayer(
    query: Float32Array,
    entryPoint: string,
    ef: number,
    level: number
  ): Promise<Array<{ id: string; distance: number }>> {
    const visited = new Set<string>([entryPoint]);
    const candidates: Array<{ id: string; distance: number }> = [];
    const results: Array<{ id: string; distance: number }> = [];

    const entryDist = this.distance(query, this.nodes.get(entryPoint)!.vector);
    candidates.push({ id: entryPoint, distance: entryDist });
    results.push({ id: entryPoint, distance: entryDist });

    while (candidates.length > 0) {
      // Get closest candidate
      candidates.sort((a, b) => a.distance - b.distance);
      const current = candidates.shift()!;

      // Check termination condition
      const worstResult = results.length > 0
        ? Math.max(...results.map((r) => r.distance))
        : Infinity;
      if (current.distance > worstResult && results.length >= ef) {
        break;
      }

      // Explore neighbors
      const node = this.nodes.get(current.id);
      if (!node) continue;

      const connections = node.connections.get(level);
      if (!connections) continue;

      for (const neighborId of connections) {
        if (visited.has(neighborId)) continue;
        visited.add(neighborId);

        const neighborNode = this.nodes.get(neighborId);
        if (!neighborNode) continue;

        const distance = this.distance(query, neighborNode.vector);

        if (results.length < ef || distance < worstResult) {
          candidates.push({ id: neighborId, distance });
          results.push({ id: neighborId, distance });

          // Keep results bounded
          if (results.length > ef) {
            results.sort((a, b) => a.distance - b.distance);
            results.pop();
          }
        }
      }
    }

    return results.sort((a, b) => a.distance - b.distance);
  }

  /**
   * OPTIMIZED searchLayer using heap-based priority queues
   * Performance: O(log n) per operation vs O(n log n) for Array.sort()
   * Expected speedup: 3-5x for large result sets
   */
  private searchLayerOptimized(
    query: Float32Array,
    normalizedQuery: Float32Array | null,
    entryPoint: string,
    ef: number,
    level: number
  ): Array<{ id: string; distance: number }> {
    const visited = new Set<string>([entryPoint]);

    // Min-heap for candidates (closest first for expansion)
    const candidates = new BinaryMinHeap<string>();

    // Max-heap for results (bounded size, tracks worst distance efficiently)
    const results = new BinaryMaxHeap<string>(ef);

    const entryNode = this.nodes.get(entryPoint)!;
    const entryDist = this.distanceOptimized(query, normalizedQuery, entryNode);

    candidates.insert(entryPoint, entryDist);
    results.insert(entryPoint, entryDist);

    while (!candidates.isEmpty()) {
      // Get closest candidate - O(log n)
      const currentDist = candidates.peekPriority()!;
      const currentId = candidates.extractMin()!;

      // Check termination: if closest candidate is worse than worst result, stop
      const worstResultDist = results.peekMaxPriority();
      if (currentDist > worstResultDist && results.size >= ef) {
        break;
      }

      // Explore neighbors
      const node = this.nodes.get(currentId);
      if (!node) continue;

      const connections = node.connections.get(level);
      if (!connections) continue;

      for (const neighborId of connections) {
        if (visited.has(neighborId)) continue;
        visited.add(neighborId);

        const neighborNode = this.nodes.get(neighborId);
        if (!neighborNode) continue;

        const distance = this.distanceOptimized(query, normalizedQuery, neighborNode);

        // Only add if within threshold or results not full
        if (results.size < ef || distance < worstResultDist) {
          candidates.insert(neighborId, distance);
          // Max-heap handles size bounding automatically - O(log n)
          results.insert(neighborId, distance);
        }
      }
    }

    // Return sorted results
    return results.toSortedArray().map(({ item, priority }) => ({
      id: item,
      distance: priority,
    }));
  }

  private selectNeighbors(
    nodeId: string,
    query: Float32Array,
    candidates: Array<{ id: string; distance: number }>,
    M: number
  ): Array<{ id: string; distance: number }> {
    return this.selectByHeuristic(candidates.filter((c) => c.id !== nodeId), M);
  }

  /**
   * Malkov & Yashunin (2018) Algorithm 4 (SELECT-NEIGHBORS-HEURISTIC),
   * without the optional `extendCandidates` step: walk candidates nearest-
   * to-base-point first, and keep a candidate only if no already-selected
   * neighbor is closer to it than the base point is — this is what
   * maintains long-range "highway" edges and graph navigability, unlike a
   * naive "M closest" rule which can cluster all of a node's connections
   * in the same direction. Previously this function ran plain M-closest
   * selection, which — per the dream-cycle 2026-12-13 postmortem — made
   * the (separately buggy) `getRandomLevel()` accidentally load-bearing:
   * fixing level assignment alone regressed real recall@10, because the
   * correctly-tall M=16 graphs it produces need this diversification to
   * stay navigable, the same way the paper's own M=16 graphs do.
   *
   * `keepPrunedConnections` (also from the paper, applied unconditionally
   * here as hnswlib does at layer 0) tops up an under-filled result from
   * the discarded candidates, closest-first, so this never leaves a node
   * with fewer than `min(M, candidates.length)` connections.
   */
  private selectByHeuristic(
    candidates: Array<{ id: string; distance: number }>,
    M: number
  ): Array<{ id: string; distance: number }> {
    if (candidates.length <= M) {
      // Matches hnswlib: the heuristic only prunes when there is a real
      // excess to choose among; otherwise keep everything.
      return candidates.slice().sort((a, b) => a.distance - b.distance);
    }

    const sorted = candidates.slice().sort((a, b) => a.distance - b.distance);
    const selected: Array<{ id: string; distance: number }> = [];
    const discarded: Array<{ id: string; distance: number }> = [];

    for (const candidate of sorted) {
      if (selected.length >= M) break;
      const candidateNode = this.nodes.get(candidate.id);
      let keep = true;
      if (candidateNode) {
        for (const sel of selected) {
          const selNode = this.nodes.get(sel.id);
          if (!selNode) continue;
          if (this.distance(candidateNode.vector, selNode.vector) < candidate.distance) {
            keep = false;
            break;
          }
        }
      }
      if (keep) {
        selected.push(candidate);
      } else {
        discarded.push(candidate);
      }
    }

    for (const candidate of discarded) {
      if (selected.length >= M) break;
      selected.push(candidate);
    }

    return selected;
  }

  private pruneConnections(node: HNSWNode, level: number, maxConnections: number): void {
    const connections = node.connections.get(level);
    if (!connections || connections.size <= maxConnections) return;

    // Calculate distances to all connections (base point is `node` itself,
    // since we're trimming its own over-full connection list)
    const distances: Array<{ id: string; distance: number }> = [];
    for (const connId of connections) {
      const connNode = this.nodes.get(connId);
      if (connNode) {
        distances.push({
          id: connId,
          distance: this.distance(node.vector, connNode.vector),
        });
      }
    }

    // Same diversification heuristic as insert-time selection, not a
    // separate naive-closest rule — otherwise pruning would silently
    // re-collapse the diversity selectNeighbors() just established.
    const toKeep = new Set(this.selectByHeuristic(distances, maxConnections).map((d) => d.id));

    // Remove excess connections
    for (const connId of connections) {
      if (!toKeep.has(connId)) {
        connections.delete(connId);
        this.nodes.get(connId)?.connections.get(level)?.delete(node.id);
      }
    }
  }

  /**
   * True when this index uses product quantization with trained codebooks.
   * Stored vectors are then PQ centroid indices, not embedding coordinates —
   * generic metric distances (cosine/euclidean/dot/manhattan) computed
   * directly on those indices are meaningless (index 5 vs index 200 has no
   * relation to embedding-space proximity). Falls back to false during the
   * pre-training bootstrap window (see Quantizer.productQuantize()), where
   * stored vectors are still sub-vector-mean floats and generic distance,
   * while imprecise, is not nonsensical — matching prior behavior exactly.
   */
  private isProductQuantized(): boolean {
    return (
      this.quantizer !== null &&
      this.config.quantization?.type === 'product' &&
      this.quantizer.isPQTrained
    );
  }

  private distance(a: Float32Array, b: Float32Array): number {
    // Pre-existing, disclosed limitation (not introduced by this fix): any
    // vector added before PQ codebook training completes is stored under a
    // sub-vector-mean fallback encoding (see Quantizer.productQuantize())
    // and is never re-encoded once training finishes — the original raw
    // vector isn't retained. isValidPQEncoding() is a *plausibility*
    // heuristic, not a proof of provenance: it structurally guards the
    // crash/out-of-bounds case (fallback values outside codebook range, or
    // non-integer), but a fallback encoding whose sub-vector means
    // coincidentally land on small non-negative integers (most concretely,
    // an all-zero or otherwise degenerate vector added pre-training) can
    // still pass the check and be silently mis-dispatched to
    // productQuantizeDistance() as if it were a real centroid assignment.
    // Closing this fully would need per-node encoding-provenance tracking
    // (e.g. a sentinel/flag threaded through HNSWNode and its persistence
    // format), out of scope for this patch — flagged as a known residual
    // risk, not treated as fully solved.
    if (
      this.isProductQuantized() &&
      this.quantizer!.isValidPQEncoding(a) &&
      this.quantizer!.isValidPQEncoding(b)
    ) {
      return this.quantizer!.productQuantizeDistance(a, b);
    }

    switch (this.config.metric) {
      case 'cosine':
        return this.cosineDistance(a, b);
      case 'euclidean':
        return this.euclideanDistance(a, b);
      case 'dot':
        return this.dotProductDistance(a, b);
      case 'manhattan':
        return this.manhattanDistance(a, b);
      default:
        return this.cosineDistance(a, b);
    }
  }

  private cosineDistance(a: Float32Array, b: Float32Array): number {
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }

    const similarity = dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
    return 1 - similarity; // Convert to distance
  }

  /**
   * OPTIMIZED: Cosine distance using pre-normalized vectors
   * Only requires dot product (no sqrt operations)
   * Performance: O(n) with ~2x speedup over standard cosine
   */
  private cosineDistanceNormalized(a: Float32Array, b: Float32Array): number {
    let dotProduct = 0;
    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
    }
    // For normalized vectors: cosine_similarity = dot_product
    // Return distance (1 - similarity)
    return 1 - dotProduct;
  }

  /**
   * Normalize a vector to unit length for O(1) cosine similarity
   */
  private normalizeVector(vector: Float32Array): Float32Array {
    let norm = 0;
    for (let i = 0; i < vector.length; i++) {
      norm += vector[i] * vector[i];
    }
    norm = Math.sqrt(norm);

    if (norm === 0) {
      return vector; // Return as-is if zero vector
    }

    const normalized = new Float32Array(vector.length);
    for (let i = 0; i < vector.length; i++) {
      normalized[i] = vector[i] / norm;
    }
    return normalized;
  }

  /**
   * OPTIMIZED distance calculation that uses pre-normalized vectors when available
   */
  private distanceOptimized(
    query: Float32Array,
    normalizedQuery: Float32Array | null,
    node: HNSWNode
  ): number {
    // Use optimized path for cosine with pre-normalized vectors
    if (
      this.config.metric === 'cosine' &&
      normalizedQuery !== null &&
      node.normalizedVector !== null
    ) {
      return this.cosineDistanceNormalized(normalizedQuery, node.normalizedVector);
    }

    // Fall back to standard distance calculation
    return this.distance(query, node.vector);
  }

  private euclideanDistance(a: Float32Array, b: Float32Array): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      const diff = a[i] - b[i];
      sum += diff * diff;
    }
    return Math.sqrt(sum);
  }

  private dotProductDistance(a: Float32Array, b: Float32Array): number {
    let dotProduct = 0;
    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
    }
    // Negative because higher dot product = more similar
    return -dotProduct;
  }

  private manhattanDistance(a: Float32Array, b: Float32Array): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      sum += Math.abs(a[i] - b[i]);
    }
    return sum;
  }
}

/**
 * Quantizer for vector compression
 */
class Quantizer {
  private config: QuantizationConfig;
  private dimensions: number;

  /** Trained PQ codebooks: codebooks[subquantizer][centroid][dimension] */
  private codebooks: number[][][] | null = null;

  /** Accumulated vectors for lazy codebook training */
  private trainingVectors: number[][] = [];

  /** Minimum number of vectors needed before training codebooks */
  private readonly pqTrainingThreshold: number = 256;

  /** Whether PQ codebooks have been trained */
  private pqTrained: boolean = false;

  constructor(config: QuantizationConfig, dimensions: number) {
    this.config = config;
    this.dimensions = dimensions;
  }

  /**
   * Export trained PQ codebooks for persistence (Dream Cycle 2026-10-03 —
   * HNSWIndex.serialize()/deserialize() previously dropped quantization
   * state entirely, silently re-breaking the product-quantization distance
   * dispatch fixed in #3093/#3094 on every reload). Returns null when this
   * isn't product quantization or training hasn't completed yet — matching
   * the existing pre-training bootstrap fallback, not a new limitation.
   */
  exportCodebooks(): number[][][] | null {
    return this.pqTrained ? this.codebooks : null;
  }

  /**
   * Restore previously-trained PQ codebooks after deserialization.
   *
   * `codebooks` comes from `JSON.parse()` on persisted (possibly corrupted)
   * data, so it is untyped input, not a trusted `number[][][]`. Validates
   * shape (`numSubquantizers` sub-arrays, each `numCentroids` centroids of
   * the expected per-subvector length) and that every value is a finite
   * number before accepting it. On any mismatch, leaves the quantizer
   * untrained (same as the pre-training bootstrap state) rather than
   * adopting data that could produce NaN/garbage distances. Returns
   * whether the codebooks were accepted.
   */
  importCodebooks(codebooks: unknown): boolean {
    const numSubquantizers = this.config.subquantizers || 8;
    const numCentroids = this.config.codebookSize || 256;
    const subvectorSize = Math.ceil(this.dimensions / numSubquantizers);

    if (!Array.isArray(codebooks) || codebooks.length !== numSubquantizers) return false;

    for (let m = 0; m < numSubquantizers; m++) {
      const start = m * subvectorSize;
      const expectedLen = Math.min(subvectorSize, this.dimensions - start);
      const sub = codebooks[m];
      if (!Array.isArray(sub) || sub.length !== numCentroids) return false;
      for (const centroid of sub) {
        if (!Array.isArray(centroid) || centroid.length !== expectedLen) return false;
        for (const value of centroid) {
          if (typeof value !== 'number' || !Number.isFinite(value)) return false;
        }
      }
    }

    this.codebooks = codebooks as number[][][];
    this.pqTrained = true;
    return true;
  }

  /**
   * Encode a vector using quantization
   */
  encode(vector: Float32Array): Float32Array {
    switch (this.config.type) {
      case 'binary':
        return this.binaryQuantize(vector);
      case 'scalar':
        return this.scalarQuantize(vector);
      case 'product':
        return this.productQuantize(vector);
      default:
        return vector;
    }
  }

  /**
   * Get compression ratio
   */
  getCompressionRatio(): number {
    switch (this.config.type) {
      case 'binary':
        return 32; // 32x compression (32 bits -> 1 bit per dimension)
      case 'scalar':
        return 32 / (this.config.bits || 8);
      case 'product':
        return this.config.subquantizers || 8;
      default:
        return 1;
    }
  }

  private binaryQuantize(vector: Float32Array): Float32Array {
    // Simple binary quantization: > 0 becomes 1, <= 0 becomes 0
    // Stored in packed format in a smaller Float32Array
    const packedLength = Math.ceil(vector.length / 32);
    const packed = new Float32Array(packedLength);

    for (let i = 0; i < vector.length; i++) {
      const packedIndex = Math.floor(i / 32);
      const bitPosition = i % 32;
      if (vector[i] > 0) {
        packed[packedIndex] = (packed[packedIndex] || 0) | (1 << bitPosition);
      }
    }

    return packed;
  }

  private scalarQuantize(vector: Float32Array): Float32Array {
    // Find min/max for normalization
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < vector.length; i++) {
      if (vector[i] < min) min = vector[i];
      if (vector[i] > max) max = vector[i];
    }

    const range = max - min || 1;
    const bits = this.config.bits || 8;
    const levels = Math.pow(2, bits);

    // Quantize each value
    const quantized = new Float32Array(vector.length + 2); // +2 for min/range
    quantized[0] = min;
    quantized[1] = range;

    for (let i = 0; i < vector.length; i++) {
      const normalized = (vector[i] - min) / range;
      quantized[i + 2] = Math.round(normalized * (levels - 1));
    }

    return quantized;
  }

  private productQuantize(vector: Float32Array): Float32Array {
    const numSubquantizers = this.config.subquantizers || 8;
    const numCentroids = this.config.codebookSize || 256;

    // Accumulate training vectors until we have enough to train codebooks
    if (!this.pqTrained) {
      this.trainingVectors.push(Array.from(vector));

      if (this.trainingVectors.length >= this.pqTrainingThreshold) {
        this.codebooks = this.trainProductQuantizer(
          this.trainingVectors,
          numSubquantizers,
          numCentroids,
        );
        this.pqTrained = true;
        this.trainingVectors = []; // Free training data
      } else {
        // Not enough data to train yet; fall back to sub-vector means
        const subvectorSize = Math.ceil(vector.length / numSubquantizers);
        const quantized = new Float32Array(numSubquantizers);
        for (let i = 0; i < numSubquantizers; i++) {
          let sum = 0;
          const start = i * subvectorSize;
          const end = Math.min(start + subvectorSize, vector.length);
          for (let j = start; j < end; j++) {
            sum += vector[j];
          }
          quantized[i] = sum / (end - start);
        }
        return quantized;
      }
    }

    // Encode: assign each sub-vector to its nearest centroid
    const subvectorSize = Math.ceil(vector.length / numSubquantizers);
    const encoded = new Float32Array(numSubquantizers);

    for (let m = 0; m < numSubquantizers; m++) {
      const start = m * subvectorSize;
      const end = Math.min(start + subvectorSize, vector.length);
      const codebook = this.codebooks![m];

      let bestIdx = 0;
      let bestDist = Infinity;
      for (let c = 0; c < codebook.length; c++) {
        let dist = 0;
        for (let d = 0; d < end - start; d++) {
          const diff = vector[start + d] - codebook[c][d];
          dist += diff * diff;
        }
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = c;
        }
      }
      // Store centroid index (fits in Uint8 when numCentroids <= 256)
      encoded[m] = bestIdx;
    }

    return encoded;
  }

  /**
   * Train Product Quantizer codebooks using k-means on sub-vector slices.
   *
   * Splits each training vector into `numSubquantizers` sub-vectors, then
   * learns `numCentroids` centroids per sub-quantizer position.
   *
   * @returns codebooks[m][c] = centroid vector for sub-quantizer m, centroid c
   */
  trainProductQuantizer(
    trainingVectors: number[][],
    numSubquantizers: number,
    numCentroids: number,
  ): number[][][] {
    const dim = trainingVectors[0].length;
    const subvectorSize = Math.ceil(dim / numSubquantizers);
    const codebooks: number[][][] = [];

    for (let m = 0; m < numSubquantizers; m++) {
      const start = m * subvectorSize;
      const end = Math.min(start + subvectorSize, dim);
      const subLen = end - start;

      // Extract sub-vectors for this position from all training vectors
      const subVectors: number[][] = trainingVectors.map((vec) => {
        const sub = new Array(subLen);
        for (let d = 0; d < subLen; d++) {
          sub[d] = vec[start + d];
        }
        return sub;
      });

      // Clamp centroids to available data points
      const effectiveK = Math.min(numCentroids, subVectors.length);
      const centroids = this.kMeans(subVectors, effectiveK, 20);
      codebooks.push(centroids);
    }

    return codebooks;
  }

  /**
   * Compute approximate squared Euclidean distance between two PQ-encoded
   * vectors using their centroid indices and the shared codebooks.
   *
   * @param encoded1 - Centroid indices for vector 1 (length = numSubquantizers).
   *   Typed Float32Array to match productQuantize()'s actual return type —
   *   indices are small integers (0..codebookSize-1) exactly representable
   *   in float32.
   * @param encoded2 - Centroid indices for vector 2 (length = numSubquantizers)
   * @param codebooks - Trained codebooks from trainProductQuantizer()
   * @returns Approximate squared Euclidean distance
   */
  productQuantizeDistance(
    encoded1: Float32Array,
    encoded2: Float32Array,
    codebooks?: number[][][],
  ): number {
    const cb = codebooks || this.codebooks;
    if (!cb) {
      throw new Error('Product quantizer codebooks not trained yet');
    }

    let totalDist = 0;
    for (let m = 0; m < encoded1.length; m++) {
      const c1 = cb[m][encoded1[m]];
      const c2 = cb[m][encoded2[m]];
      for (let d = 0; d < c1.length; d++) {
        const diff = c1[d] - c2[d];
        totalDist += diff * diff;
      }
    }
    return totalDist;
  }

  /**
   * K-means clustering.
   *
   * Partitions `data` into `k` clusters and returns the centroid vectors.
   * Initialisation picks the first k data points (deterministic, avoids
   * the overhead of k-means++ for the small sub-vector slices used in PQ).
   */
  private kMeans(data: number[][], k: number, maxIter: number = 20): number[][] {
    const dim = data[0].length;

    // Initialise centroids from the first k data points
    const centroids: number[][] = data.slice(0, k).map((v) => [...v]);

    for (let iter = 0; iter < maxIter; iter++) {
      // --- Assign each point to nearest centroid ---
      const assignments = new Int32Array(data.length);
      for (let i = 0; i < data.length; i++) {
        let bestDist = Infinity;
        let bestIdx = 0;
        for (let j = 0; j < k; j++) {
          let dist = 0;
          for (let d = 0; d < dim; d++) {
            const diff = data[i][d] - centroids[j][d];
            dist += diff * diff;
          }
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = j;
          }
        }
        assignments[i] = bestIdx;
      }

      // --- Update centroids ---
      const sums = Array.from({ length: k }, () => new Float64Array(dim));
      const counts = new Int32Array(k);
      for (let i = 0; i < data.length; i++) {
        const c = assignments[i];
        counts[c]++;
        for (let d = 0; d < dim; d++) {
          sums[c][d] += data[i][d];
        }
      }

      let converged = true;
      for (let j = 0; j < k; j++) {
        if (counts[j] === 0) continue; // Dead centroid, leave unchanged
        for (let d = 0; d < dim; d++) {
          const newVal = sums[j][d] / counts[j];
          if (Math.abs(newVal - centroids[j][d]) > 1e-6) converged = false;
          centroids[j][d] = newVal;
        }
      }

      if (converged) break;
    }

    return centroids;
  }

  /**
   * Whether the product quantizer codebooks are trained and ready for encoding.
   */
  get isPQTrained(): boolean {
    return this.pqTrained;
  }

  /**
   * Access trained codebooks (null if not yet trained).
   */
  getCodebooks(): number[][][] | null {
    return this.codebooks;
  }

  /**
   * True when `encoded` looks like a real trained-codebook PQ encoding
   * (length matches numSubquantizers, every value is a non-negative integer
   * in range for its sub-quantizer's codebook). False for the pre-training
   * sub-vector-mean fallback (see productQuantize()), which cannot be
   * compared via productQuantizeDistance() without corrupting results or
   * indexing out of bounds.
   */
  isValidPQEncoding(encoded: Float32Array): boolean {
    if (!this.codebooks || encoded.length !== this.codebooks.length) return false;
    for (let m = 0; m < encoded.length; m++) {
      const idx = encoded[m];
      if (!Number.isInteger(idx) || idx < 0 || idx >= this.codebooks[m].length) return false;
    }
    return true;
  }
}

// ===== Persistence Helpers (ADR-125 Phase 3) =====

function readLengthPrefixedString(
  buf: Buffer,
  offset: number
): { value: string; offset: number } {
  if (offset + 4 > buf.length) {
    throw new Error(`HNSWIndex.deserialize: truncated string length at offset ${offset}`);
  }
  const len = buf.readUInt32BE(offset);
  const start = offset + 4;
  const end = start + len;
  if (end > buf.length) {
    throw new Error(
      `HNSWIndex.deserialize: truncated string payload at offset ${offset} (needed ${len} bytes, have ${buf.length - start})`
    );
  }
  const value = buf.toString('utf-8', start, end);
  return { value, offset: end };
}

function readFloat32Array(
  buf: Buffer,
  offset: number
): { value: Float32Array; offset: number } {
  if (offset + 4 > buf.length) {
    throw new Error(`HNSWIndex.deserialize: truncated array length at offset ${offset}`);
  }
  const floatCount = buf.readUInt32BE(offset);
  const start = offset + 4;
  const byteLen = floatCount * 4;
  const end = start + byteLen;
  if (end > buf.length) {
    throw new Error(
      `HNSWIndex.deserialize: truncated array payload at offset ${offset} (needed ${byteLen} bytes, have ${buf.length - start})`
    );
  }
  // Copy into a fresh ArrayBuffer so Float32Array isn't a view onto the original
  // (de-aligned) Node Buffer pool.
  const copy = new ArrayBuffer(byteLen);
  new Uint8Array(copy).set(new Uint8Array(buf.buffer, buf.byteOffset + start, byteLen));
  return { value: new Float32Array(copy), offset: end };
}

export default HNSWIndex;
