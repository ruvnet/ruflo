/**
 * Consensus voting through coordination_consensus and hive-mind_consensus.
 *
 * - coordination_consensus counted a vote from any voterId, registered node
 *   or not: one "ghost" vote approved a BFT proposal in a store with no nodes.
 * - Both tools flagged a voter as Byzantine for accepting one proposal and
 *   rejecting an unrelated one, and then refused that honest vote.
 * - A voter flagged for flipping its vote on one proposal had that vote
 *   deleted, after which it could simply vote on the proposal again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coordinationTools } from '../src/mcp-tools/coordination-tools.js';
import { hiveMindTools } from '../src/mcp-tools/hive-mind-tools.js';
import { agentTools } from '../src/mcp-tools/agent-tools.js';

vi.mock('../src/ruvector/graph-backend.js', () => ({ addNode: vi.fn() }));

type Result = Record<string, any>;
const call = (tools: typeof coordinationTools, name: string) => {
  const t = tools.find(x => x.name === name);
  if (!t) throw new Error(`tool not found: ${name}`);
  return (input: Record<string, unknown>) => t.handler(input) as Promise<Result>;
};
const consensus = call(coordinationTools, 'coordination_consensus');
const node = call(coordinationTools, 'coordination_node');
const hive = call(hiveMindTools, 'hive-mind_consensus');

let dir: string;
let prevCwd: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'consensus-voters-'));
  prevCwd = process.env.CLAUDE_FLOW_CWD;
  process.env.CLAUDE_FLOW_CWD = dir;
});

afterEach(() => {
  if (prevCwd === undefined) delete process.env.CLAUDE_FLOW_CWD;
  else process.env.CLAUDE_FLOW_CWD = prevCwd;
  rmSync(dir, { recursive: true, force: true });
});

async function addNodes(...ids: string[]) {
  for (const nodeId of ids) expect((await node({ action: 'add', nodeId })).success).toBe(true);
}
const proposeBft = async () => (await consensus({ action: 'propose', strategy: 'bft', proposal: { x: 1 } })).proposalId as string;
const vote = (proposalId: string, voterId: string, accept: boolean) =>
  consensus({ action: 'vote', proposalId, voterId, vote: accept ? 'accept' : 'reject' });

describe('coordination_consensus voters', () => {
  it('refuses a vote from an id that is not a registered node, even with no nodes at all', async () => {
    const id = await proposeBft();
    const r = await vote(id, 'ghost', true);
    expect(r.success).toBe(false);
    expect((await consensus({ action: 'status', proposalId: id })).status).toBe('pending');
  });

  it('does not let unregistered ids reach quorum', async () => {
    await addNodes('n0', 'n1', 'n2', 'n3');
    const id = await proposeBft();
    for (const g of ['g1', 'g2', 'g3']) expect((await vote(id, g, true)).success).toBe(false);
    const status = await consensus({ action: 'status', proposalId: id });
    expect(status.status).toBe('pending');
    expect(status.votesFor).toBe(0);
  });

  it('still approves with enough registered voters', async () => {
    await addNodes('n0', 'n1', 'n2', 'n3'); // bft needs 3 of 4
    const id = await proposeBft();
    await vote(id, 'n0', true);
    await vote(id, 'n1', true);
    const last = await vote(id, 'n2', true);
    expect(last.success).toBe(true);
    expect((await consensus({ action: 'status', proposalId: id })).result).toBe('approved');
  });

  it('accepting one proposal and rejecting another is not Byzantine', async () => {
    await addNodes('n0', 'n1', 'n2', 'n3');
    const a = await proposeBft();
    const b = await proposeBft();
    expect((await vote(a, 'n1', true)).success).toBe(true);
    const r = await vote(b, 'n1', false);
    expect(r.byzantineDetected).toBeUndefined();
    expect(r.success).toBe(true);
    expect((await consensus({ action: 'status', proposalId: b })).votesAgainst).toBe(1);
  });

  it('a voter caught flipping its vote cannot vote on that proposal again', async () => {
    await addNodes('n0', 'n1', 'n2', 'n3');
    const id = await proposeBft();
    await vote(id, 'n1', true);
    expect((await vote(id, 'n1', false)).byzantineDetected).toBe(true);
    const again = await vote(id, 'n1', true);
    expect(again.success).toBe(false);
    const status = await consensus({ action: 'status', proposalId: id });
    expect(status.votesFor).toBe(0);
    expect(status.votesAgainst).toBe(0);
  });
});

describe('hive-mind_consensus voters', () => {
  beforeEach(async () => {
    const spawn = call(agentTools, 'agent_spawn');
    const join = call(hiveMindTools, 'hive-mind_join');
    expect((await call(hiveMindTools, 'hive-mind_init')({ consensus: 'byzantine' })).success).toBe(true);
    for (let i = 0; i < 4; i++) {
      expect((await spawn({ agentId: `worker-${i}`, agentType: 'worker', model: 'sonnet' })).success).toBe(true);
      expect((await join({ agentId: `worker-${i}` })).success).toBe(true);
    }
  });
  const proposeHive = async () => (await hive({ action: 'propose', type: 'general', value: 'x', strategy: 'bft' })).proposalId as string;

  it('accepting one proposal and rejecting another of the same type is not Byzantine', async () => {
    const a = await proposeHive();
    const b = await proposeHive();
    expect((await hive({ action: 'vote', proposalId: a, voterId: 'worker-1', vote: true })).error).toBeUndefined();
    const r = await hive({ action: 'vote', proposalId: b, voterId: 'worker-1', vote: false });
    expect(r.byzantineDetected).toBeUndefined();
    expect(r.error).toBeUndefined();
  });

  it('a voter caught flipping its vote cannot vote on that proposal again', async () => {
    const id = await proposeHive();
    await hive({ action: 'vote', proposalId: id, voterId: 'worker-1', vote: true });
    expect((await hive({ action: 'vote', proposalId: id, voterId: 'worker-1', vote: false })).byzantineDetected).toBe(true);
    const again = await hive({ action: 'vote', proposalId: id, voterId: 'worker-1', vote: true });
    expect(again.error).toBeDefined();
    const status = await hive({ action: 'status', proposalId: id });
    expect(status.votes?.for ?? status.votesFor).toBe(0);
  });
});
