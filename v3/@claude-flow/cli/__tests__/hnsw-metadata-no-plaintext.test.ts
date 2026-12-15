/**
 * hnsw.metadata.json kept a plaintext copy of every memory's content beside
 * the HNSW index: written with no regard for encryption at rest (memory.db
 * itself was encrypted), and left behind after `memory delete`, which runs in
 * a process that never opened the index. The file now holds only what the
 * index needs to resolve a hit (id, key, namespace), is encrypted when
 * encryption at rest is on, drops deleted entries from any process, and an
 * older file that still holds content is scrubbed when it is next read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A vector engine that persists per storagePath across instances, like
// @ruvector/core's VectorDb. Registered under both module IDs, see
// hnsw-metadata-atomic-4739.test.ts.
const store = vi.hoisted(() => new Map<string, Map<string, Float32Array>>());
const ruvectorCoreStub = vi.hoisted(() => () => ({
  default: {
    VectorDb: class {
      private readonly vectors: Map<string, Float32Array>;
      constructor(options: { storagePath: string }) {
        if (!store.has(options.storagePath)) store.set(options.storagePath, new Map());
        this.vectors = store.get(options.storagePath)!;
      }
      async len() { return this.vectors.size; }
      async insert(item: { id: string; vector: Float32Array }) { this.vectors.set(item.id, item.vector); }
      async search({ vector, k }: { vector: Float32Array; k: number }) {
        const cos = (a: Float32Array, b: Float32Array) => {
          let d = 0, x = 0, y = 0;
          for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] ** 2; y += b[i] ** 2; }
          return d / Math.sqrt(x * y);
        };
        return [...this.vectors].filter(([, v]) => v.length === vector.length)
          .map(([id, v]) => ({ id, score: 1 - cos(vector, v) }))
          .sort((a, b) => a.score - b.score).slice(0, k);
      }
    },
  },
}));
vi.mock('/@id/@ruvector/core', ruvectorCoreStub);
vi.mock('@ruvector/core', ruvectorCoreStub);
vi.mock('bcryptjs', () => ({}));

import * as memory from '../src/memory/memory-initializer.js';
import { existingFileIsEncrypted } from '../src/fs-secure.js';

const CANARY = 'SECRET-CANARY-7f3a payroll export password hint';
let root: string;
let metadataPath: string;
const metadataText = () => fs.readFileSync(metadataPath, 'latin1');

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'ruflo-hnsw-plain-'));
  metadataPath = join(root, 'hnsw.metadata.json');
  vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', root);
  vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '1');
  vi.stubEnv('CLAUDE_FLOW_ENCRYPT_AT_REST', '0');
  memory.clearHNSWIndex();
  memory._resetMemoryRootCache();
  store.clear();
});

afterEach(() => {
  memory.clearHNSWIndex();
  memory._resetMemoryRootCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('hnsw.metadata.json holds no memory content', () => {
  it('writes only id, key and namespace', async () => {
    expect(await memory.addToHNSWIndex('v1', [1, 0, 0], { id: 'v1', key: 'payroll', namespace: 'n', content: CANARY })).toBe(true);

    expect(metadataText()).not.toContain('SECRET-CANARY');
    expect(JSON.parse(metadataText())).toEqual([['v1', { id: 'v1', key: 'payroll', namespace: 'n' }]]);
  });

  it('is encrypted when encryption at rest is on, and still reloads', async () => {
    vi.stubEnv('CLAUDE_FLOW_ENCRYPT_AT_REST', '1');
    vi.stubEnv('CLAUDE_FLOW_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
    expect(await memory.addToHNSWIndex('v1', [1, 0, 0], { id: 'v1', key: 'payroll', namespace: 'n', content: CANARY })).toBe(true);

    expect(existingFileIsEncrypted(metadataPath)).toBe(true);
    expect(metadataText()).not.toContain('payroll');

    memory.clearHNSWIndex();
    const reloaded = await memory.getHNSWIndex({ dimensions: 3 });
    expect(reloaded?.entries.get('v1')).toMatchObject({ id: 'v1', key: 'payroll', namespace: 'n' });
  });

  it('scrubs the content out of a file an older version wrote, when it is read', async () => {
    fs.writeFileSync(metadataPath, JSON.stringify([['v1', { id: 'v1', key: 'payroll', namespace: 'n', content: CANARY }]]));

    const index = await memory.getHNSWIndex({ dimensions: 3 });
    expect(index?.entries.get('v1')).toMatchObject({ id: 'v1', key: 'payroll', namespace: 'n' });
    expect(metadataText()).not.toContain('SECRET-CANARY');
    expect(metadataText()).toContain('payroll');
  });
});

describe('deleting from a process that never opened the index', () => {
  async function storeAndForgetIndex(key: string, namespace: string): Promise<void> {
    expect((await memory.initializeMemoryDatabase({ force: true, migrate: false })).success).toBe(true);
    expect((await memory.storeEntry({ key, namespace, value: CANARY, generateEmbeddingFlag: true } as never)).success).toBe(true);
    expect(metadataText()).toContain(key);
    // The next CLI command is a new process: no index is open in it.
    memory.clearHNSWIndex();
  }

  it('memory delete removes the entry from hnsw.metadata.json', async () => {
    await storeAndForgetIndex('payroll', 'n');

    expect((await memory.deleteEntry({ key: 'payroll', namespace: 'n' })).deleted).toBe(true);
    expect(metadataText()).not.toContain('payroll');
    expect(metadataText()).not.toContain('SECRET-CANARY');
  });

  it('purging a namespace removes its entries from hnsw.metadata.json', async () => {
    await storeAndForgetIndex('payroll', 'n');

    expect((await memory.purgeNamespace({ namespace: 'n' })).deletedCount).toBe(1);
    expect(metadataText()).not.toContain('payroll');
  });
});

describe('search through a reloaded index', () => {
  it('still returns the content, read from the store', async () => {
    expect((await memory.initializeMemoryDatabase({ force: true, migrate: false })).success).toBe(true);
    expect((await memory.storeEntry({ key: 'payroll', namespace: 'n', value: CANARY, generateEmbeddingFlag: true } as never)).success).toBe(true);
    memory.clearHNSWIndex();
    expect(await memory.getHNSWIndex()).not.toBeNull();

    const { results } = await memory.searchEntries({ query: CANARY, namespace: 'n', limit: 1, threshold: 0.1 });
    expect(results[0]).toMatchObject({ key: 'payroll' });
    expect(results[0].content).toContain('SECRET-CANARY');
  });
});
