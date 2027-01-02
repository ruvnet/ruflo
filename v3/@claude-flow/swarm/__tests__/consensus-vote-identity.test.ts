/**
 * Dream Cycle 2026-12-29 (swarm): RaftConsensus.vote() and
 * ByzantineConsensus.vote() folded any caller-supplied `vote.voterId` into
 * the proposal's vote tally with no check it belonged to a known peer/node.
 * checkConsensus()/quorumSize() size quorum from the real peer/node count,
 * so a caller could fabricate an unbounded number of distinct unregistered
 * voterIds to push approvingWeight past quorum regardless of what real
 * peers/nodes decided — a quorum-forgery gap. Mirrors the isKnownVoter()
 * guard already reviewed and accepted for gossip.ts (#5396).
 *
 * This does not touch transport-level sender authentication (a separate,
 * deeper, disclosed-not-fixed gap) — only the narrower "was voterId ever
 * checked against any known identity at all" hole.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { RaftConsensus, createRaftConsensus } from '../src/consensus/raft.js';
import { ByzantineConsensus } from '../src/consensus/byzantine.js';

const vote = (voterId: string, approve: boolean) => ({
  voterId,
  approve,
  confidence: 1.0,
  timestamp: new Date(),
});

async function electedLeader(peerCount: number): Promise<RaftConsensus> {
  const raft = createRaftConsensus('leader', {
    threshold: 0.66,
    timeoutMs: 1000,
    electionTimeoutMinMs: 20,
    electionTimeoutMaxMs: 40,
    heartbeatIntervalMs: 25,
  });
  const elected = new Promise<void>(resolve => raft.once('leader.elected', () => resolve()));
  await raft.initialize();
  for (let i = 0; i < peerCount; i++) raft.addPeer(`peer-${i}`);
  await elected;
  expect(raft.isLeader()).toBe(true);
  return raft;
}

function bftCluster(n: number): ByzantineConsensus {
  const bft = new ByzantineConsensus('node-0', {});
  for (let i = 1; i < n; i++) bft.addNode(`node-${i}`);
  bft.electPrimary();
  return bft;
}

describe('RaftConsensus.vote() rejects votes from unregistered voterIds', () => {
  let raft: RaftConsensus | undefined;
  afterEach(async () => {
    await raft?.shutdown();
    raft = undefined;
  });

  it('[discriminating] forged voterIds cannot push a 3-voter proposal to accepted on their own', async () => {
    raft = await electedLeader(2); // 3 voters total: leader + peer-0 + peer-1
    const proposal = await raft.propose({ op: 'forged-votes' });

    // Leader already self-voted inside propose(). Quorum needs one more real
    // approval. Fabricate 5 distinct unregistered voterIds instead.
    for (let i = 0; i < 5; i++) {
      await raft.vote(proposal.id, vote(`attacker-${i}`, true));
    }
    expect(proposal.status).toBe('pending');

    // A real peer's vote is still required and still works.
    await raft.vote(proposal.id, vote('peer-0', true));
    expect(proposal.status).toBe('accepted');
  });

  it('[discriminating] emits vote.rejected with reason unknown-voter for a forged id', async () => {
    raft = await electedLeader(1);
    const proposal = await raft.propose({ op: 'rejection-event' });
    const rejected: Array<{ proposalId: string; voterId: string; reason: string }> = [];
    raft.on('vote.rejected', (e: any) => rejected.push(e));

    await raft.vote(proposal.id, vote('attacker-0', true));

    expect(rejected).toEqual([
      { proposalId: proposal.id, voterId: 'attacker-0', reason: 'unknown-voter' },
    ]);
  });

  it('[control] a known peer id still votes normally', async () => {
    raft = await electedLeader(1);
    const proposal = await raft.propose({ op: 'control' });
    await raft.vote(proposal.id, vote('peer-0', true));
    expect(proposal.status).toBe('accepted');
  });
});

describe('ByzantineConsensus.vote() rejects votes from unregistered voterIds', () => {
  let bft: ByzantineConsensus | undefined;
  afterEach(async () => {
    await bft?.shutdown();
    bft = undefined;
  });

  it('[discriminating] forged voterIds cannot push a 4-node proposal to accepted on their own', async () => {
    bft = bftCluster(4); // f=1, quorum = floor((4+1)/2)+1 = 3
    const proposal = await bft.propose({ decision: 'forged-votes' });
    // vote() tallies are a separate acceptance path from propose()'s own
    // pre-prepare/prepare messages (see byzantine.ts's own comment at
    // handleCommit); the primary must cast its vote() explicitly too.
    expect(proposal.status).toBe('pending');

    for (let i = 0; i < 5; i++) {
      await bft.vote(proposal.id, vote(`attacker-${i}`, true));
    }
    expect(proposal.status).toBe('pending');

    await bft.vote(proposal.id, vote('node-0', true));
    await bft.vote(proposal.id, vote('node-1', true));
    expect(proposal.status).toBe('pending'); // 2 real votes, quorum is 3

    await bft.vote(proposal.id, vote('node-2', true));
    expect(proposal.status).toBe('accepted');
  });

  it('[discriminating] emits vote.rejected with reason unknown-voter for a forged id', async () => {
    bft = bftCluster(4);
    const proposal = await bft.propose({ decision: 'rejection-event' });
    const rejected: Array<{ proposalId: string; voterId: string; reason: string }> = [];
    bft.on('vote.rejected', (e: any) => rejected.push(e));

    await bft.vote(proposal.id, vote('attacker-0', true));

    expect(rejected).toEqual([
      { proposalId: proposal.id, voterId: 'attacker-0', reason: 'unknown-voter' },
    ]);
  });

  it('[control] known node ids still vote normally', async () => {
    bft = bftCluster(3); // f=0, quorum = floor((3+0)/2)+1 = 2
    const proposal = await bft.propose({ decision: 'control' });
    await bft.vote(proposal.id, vote('node-0', true));
    await bft.vote(proposal.id, vote('node-1', true));
    expect(proposal.status).toBe('accepted');
  });
});
