/**
 * Regression guard for #5349 — `bridgeSearchEntries` embedded the query via
 * `embedForBridge` and discarded everything but the vector, so the search
 * layer had no way to know the embedder backend was `mock` and `memory_search`
 * answered normally with meaningless scores.
 *
 * Fix: `bridgeSearchEntries` returns `embeddingBackend` alongside the
 * results — `'onnx'` when a real model produced the query vector, `'mock'`
 * when no real model was available and the search ran BM25-only. The local
 * chain is a mocked ruvector ONNX embedder whose vectors are CONCEPT-keyed,
 * so the onnx case can only succeed semantically. No network, no real model.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const local = vi.hoisted(() => ({
  ruvectorAvailable: true,
  // Two orthogonal "concepts"; any text about retrying-with-delay maps to A.
  vec(text: string): number[] {
    const a = /backoff|retry|retries|reconnect|wait/i.test(text);
    return Array.from({ length: 384 }, (_, i) => (a ? (i % 2 === 0 ? 1 : 0) : (i % 2 === 0 ? 0 : 1)));
  },
}));

vi.mock('@huggingface/transformers', () => ({ pipeline: undefined }));
vi.mock('@xenova/transformers', () => ({ pipeline: undefined }));
vi.mock('agentic-flow/reasoningbank', () => ({ computeEmbedding: undefined }));
vi.mock('agentic-flow', () => ({ embeddings: undefined }));
vi.mock('ruvector', () => ({
  get initOnnxEmbedder() {
    return local.ruvectorAvailable ? async () => {} : undefined;
  },
  getOptimizedOnnxEmbedder: () => ({ embed: async (t: string) => local.vec(t) }),
}));

const CONTENT = 'use exponential backoff for flaky network retries';
// No token of length > 1 in common with CONTENT (or its JSON envelope).
const QUERY = 'wait longer between reconnect attempts';

let root: string;
let dbPath: string;
let db: Database.Database;

type AgentdbEmbedder = { pipeline?: unknown; embed: (t: string) => Promise<Float32Array> } | null;

async function setup(embedder: AgentdbEmbedder) {
  vi.resetModules();
  // Load memory-initializer up front. When the bridge's fire-and-forget rescue
  // and the search path dynamic-import modules at the same moment, vitest's
  // module runner was observed to hand one caller a partially-evaluated
  // memory-initializer (TDZ error) or the real, un-mocked `ruvector`. Native
  // ESM awaits one evaluation for both, so this removes a test-runner
  // artifact. The cases below also keep the rescue out of the picture (either
  // no embedder, or `pipeline` set) so they test the search path alone.
  await import('../src/memory/memory-initializer.js');
  const bridge = await import('../src/memory/memory-bridge.js');
  bridge.__setMemoryBridgeRegistryForTests({
    getAgentDB: () => ({ database: db, embedder }),
    get: () => null,
  });
  return { bridge };
}

beforeEach(() => {
  delete process.env.CLAUDE_FLOW_DISABLE_BRIDGE;
  delete process.env.RUFLO_REQUIRE_REAL_EMBEDDINGS;
  local.ruvectorAvailable = true;
  root = mkdtempSync(join(tmpdir(), 'ruflo-5349-'));
  dbPath = join(root, 'memory.db');
  db = new Database(dbPath);
  db.exec(`CREATE TABLE memory_entries (
    id INTEGER PRIMARY KEY, key TEXT, namespace TEXT, content TEXT,
    embedding TEXT, provenance_type TEXT, status TEXT,
    expires_at INTEGER, updated_at INTEGER
  )`);
  db.prepare(
    'INSERT INTO memory_entries (key, namespace, content, embedding, provenance_type, status, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'note/backoff', 'default', CONTENT,
    JSON.stringify(local.vec(CONTENT)), 'tool_result', 'active', null, Date.now(),
  );
});

afterEach(async () => {
  const { __setMemoryBridgeRegistryForTests } = await import('../src/memory/memory-bridge.js');
  __setMemoryBridgeRegistryForTests(null);
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe('bridgeSearchEntries reports the embedder backend (#5349)', () => {
  it('mock backend: no agentdb embedder and no local model -> embeddingBackend is mock', async () => {
    local.ruvectorAvailable = false;
    const { bridge } = await setup(null);

    const result = await bridge.bridgeSearchEntries({ query: 'exponential backoff retries', dbPath });

    expect(result?.success).toBe(true);
    // Pre-fix: this field did not exist — the caller could not tell the
    // search had run BM25-only on hash vectors.
    expect(result?.embeddingBackend).toBe('mock');
    // The search still finds the row lexically; only the backend signal is new.
    expect(result?.results.length).toBeGreaterThan(0);
  });

  it('onnx backend: healthy agentdb embedder -> embeddingBackend is onnx', async () => {
    const healthy = { pipeline: {}, embed: async (t: string) => new Float32Array(local.vec(t)) };
    const { bridge } = await setup(healthy);

    const result = await bridge.bridgeSearchEntries({ query: QUERY, dbPath });

    expect(result?.success).toBe(true);
    expect(result?.embeddingBackend).toBe('onnx');
    // Semantic match: the query shares no words with the stored content.
    expect(result?.results.length).toBeGreaterThan(0);
  });
});
