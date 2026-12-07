/**
 * #5287: agentdb_causal-edge writes the edge to graph_edges (the table
 * agentdb_graph-query reads), but agentdb_causal-edge-delete only soft-deleted
 * the bridge's memory_entries mirror and reported deleted:true. graph-query kept
 * returning the neighbour. The delete tools must remove the graph_edges rows and
 * report what actually went.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const state = vi.hoisted(() => ({
  dbPath: '',
  nativeGraph: false,
  bridgeEdgeResult: null as Record<string, unknown> | null,
  bridgeNodeResult: null as Record<string, unknown> | null,
}));

vi.mock('../src/ruvector/graph-backend.js', () => ({
  isGraphBackendAvailable: async () => state.nativeGraph,
  recordCausalEdge: async () => ({ success: false }),
}));
vi.mock('../src/memory/memory-bridge.js', () => ({
  bridgeRecordCausalEdge: async () => ({ success: true }),
  bridgeDeleteCausalEdge: async () => state.bridgeEdgeResult,
  bridgeDeleteCausalNode: async () => state.bridgeNodeResult,
}));
vi.mock('../src/memory/graph-edge-writer.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/memory/graph-edge-writer.js')>();
  return {
    ...real,
    getBridgeDb: (p?: string, o?: { createIfMissing?: boolean }) => real.getBridgeDb(p ?? state.dbPath, o),
    deleteGraphEdgesByEndpoints: (s: string, t: string, r?: string) => real.deleteGraphEdgesByEndpoints(s, t, r, state.dbPath),
    deleteGraphEdgesForNode: (n: string) => real.deleteGraphEdgesForNode(n, state.dbPath),
  };
});

let dir: string;
const ORIGINAL_BRIDGE = process.env.CLAUDE_FLOW_DISABLE_BRIDGE;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'ruflo-5287-'));
  state.dbPath = path.join(dir, 'memory.db');
  // Initialize on the sql.js path so the file exists before the native writer opens it.
  process.env.CLAUDE_FLOW_DISABLE_BRIDGE = '1';
  state.nativeGraph = false;
  // What the issue observed: the bridge soft-deleted its own mirror row.
  state.bridgeEdgeResult = { success: true, deleted: true, sourceId: 'mem:a', targetId: 'mem:b', controller: 'bridge-fallback', guarded: true };
  state.bridgeNodeResult = { success: true, deletedNode: false, deletedEdges: 0, nodeId: 'mem:a', controller: 'bridge-fallback', guarded: true };
  const { initializeMemoryDatabase } = await import('../src/memory/memory-initializer.js');
  expect((await initializeMemoryDatabase({ dbPath: state.dbPath, verbose: false })).success).toBe(true);
});

afterEach(async () => {
  const { _resetBridgeDb } = await import('../src/memory/graph-edge-writer.js');
  _resetBridgeDb();
  if (ORIGINAL_BRIDGE === undefined) delete process.env.CLAUDE_FLOW_DISABLE_BRIDGE;
  else process.env.CLAUDE_FLOW_DISABLE_BRIDGE = ORIGINAL_BRIDGE;
  rmSync(dir, { recursive: true, force: true });
});

async function seed(sourceId: string, targetId: string, relation: string) {
  const { insertGraphEdge } = await import('../src/memory/graph-edge-writer.js');
  expect(await insertGraphEdge({ sourceId, targetId, relation, dbPath: state.dbPath })).toBe(true);
}

async function neighbours(nodeId: string): Promise<number> {
  const { agentdbGraphQuery } = await import('../src/mcp-tools/agentdb-tools.js');
  const r = await agentdbGraphQuery.handler({ nodeId, mode: 'k-hop', depth: 1 }) as Record<string, unknown>;
  expect(r.success).toBe(true);
  return r.count as number;
}

describe('agentdb_causal-edge-delete reaches graph_edges (#5287)', () => {
  it('the deleted edge is gone from graph-query', async () => {
    await seed('mem:a', 'mem:b', 'caused');
    expect(await neighbours('mem:a')).toBe(1);

    const { agentdbCausalEdgeDelete } = await import('../src/mcp-tools/agentdb-tools.js');
    const r = await agentdbCausalEdgeDelete.handler({ sourceId: 'mem:a', targetId: 'mem:b', relation: 'caused' }) as Record<string, unknown>;
    expect(r.deleted).toBe(true);
    expect(r.graphEdgesDeleted).toBe(1);
    expect(await neighbours('mem:a')).toBe(0);
  });

  it('matches the mem: prefix agentdb_causal-edge adds to bare IDs', async () => {
    await seed('mem:x', 'mem:y', 'caused');
    state.bridgeEdgeResult = null;
    const { agentdbCausalEdgeDelete } = await import('../src/mcp-tools/agentdb-tools.js');
    const r = await agentdbCausalEdgeDelete.handler({ sourceId: 'x', targetId: 'y' }) as Record<string, unknown>;
    expect(r.deleted).toBe(true);
    expect(r.controller).toBe('graph-edges');
    expect(await neighbours('mem:x')).toBe(0);
  });

  it('a relation filter leaves other relations between the same nodes alone', async () => {
    await seed('mem:a', 'mem:b', 'caused');
    await seed('mem:a', 'mem:b', 'related');
    const { agentdbCausalEdgeDelete } = await import('../src/mcp-tools/agentdb-tools.js');
    const r = await agentdbCausalEdgeDelete.handler({ sourceId: 'mem:a', targetId: 'mem:b', relation: 'caused' }) as Record<string, unknown>;
    expect(r.graphEdgesDeleted).toBe(1);
    const { queryEdgesBySource } = await import('../src/memory/graph-edge-writer.js');
    const left = await queryEdgesBySource('mem:a', undefined, state.dbPath);
    expect(left.map((e) => e.relation)).toEqual(['related']);
  });

  it('reports deleted:false when nothing matched anywhere', async () => {
    state.bridgeEdgeResult = { success: false, deleted: false, sourceId: 'mem:a', targetId: 'mem:b', controller: 'native-unsupported', error: 'no row' };
    const { agentdbCausalEdgeDelete } = await import('../src/mcp-tools/agentdb-tools.js');
    const r = await agentdbCausalEdgeDelete.handler({ sourceId: 'mem:a', targetId: 'mem:b' }) as Record<string, unknown>;
    expect(r.deleted).toBe(false);
    expect(r.success).toBe(false);
    expect(r.graphEdgesDeleted).toBe(0);
  });

  it('says a native graph-node copy is kept when that backend is in use', async () => {
    state.nativeGraph = true;
    await seed('mem:a', 'mem:b', 'caused');
    const { agentdbCausalEdgeDelete } = await import('../src/mcp-tools/agentdb-tools.js');
    const r = await agentdbCausalEdgeDelete.handler({ sourceId: 'mem:a', targetId: 'mem:b' }) as Record<string, unknown>;
    expect(r.deleted).toBe(true);
    expect(r.nativeEdgeRetained).toBe(true);
    expect(String(r.note)).toMatch(/no delete API/);
  });
});

describe('agentdb_causal-node-delete cascades into graph_edges (#5287)', () => {
  it('removes every edge touching the node on either side', async () => {
    await seed('mem:a', 'mem:b', 'caused');
    await seed('mem:c', 'mem:a', 'related');
    await seed('mem:b', 'mem:c', 'caused');
    const { agentdbCausalNodeDelete } = await import('../src/mcp-tools/agentdb-tools.js');
    const r = await agentdbCausalNodeDelete.handler({ nodeId: 'mem:a' }) as Record<string, unknown>;
    expect(r.success).toBe(true);
    expect(r.graphEdgesDeleted).toBe(2);
    expect(await neighbours('mem:a')).toBe(0);
    expect(await neighbours('mem:b')).toBe(1);
  });
});
