/**
 * Dream Cycle 2026-12-14 (swarm) — GossipConsensus vote-identity gap.
 *
 * GossipConsensus.vote()/handleVoteMessage() accepted any `voterId` string
 * with zero check that it belongs to a node this instance actually knows
 * about (itself, or a peer added via addNode()). A caller — local, or via a
 * gossiped 'vote' message over a wired transport — could fabricate an
 * unbounded number of distinct unregistered voterIds and inflate a
 * proposal's vote count past convergenceThreshold, since checkConvergence()
 * only ever looks at votes.size / totalNodes. This does not fix sender
 * authentication of the enclosing message (disclosed, not fixed) — only the
 * narrower "was voterId ever validated at all" gap.
 */
import { describe, it, expect } from 'vitest';
import { GossipConsensus } from '../src/consensus/gossip.js';
import { LocalTransport, LocalTransportRegistry } from '../src/consensus/transport.js';

describe('GossipConsensus — vote identity validation (2026-12-14)', () => {
  it('[discriminating] vote() rejects a voterId never registered via addNode()', async () => {
    const gossip = new GossipConsensus('a', { gossipIntervalMs: 1_000_000 });
    await gossip.initialize();
    gossip.addNode('voter-real');

    const proposal = await gossip.propose({ decision: 'sybil-vote-stuffing-test' });

    const rejections: unknown[] = [];
    gossip.on('vote.rejected', (e) => rejections.push(e));

    // Forge 5 distinct unregistered identities — pre-fix this inflated
    // proposal.votes.size without bound; post-fix none of them count.
    for (let i = 0; i < 5; i++) {
      await gossip.vote(proposal.id, {
        voterId: `forged-sybil-${i}`,
        approve: true,
        confidence: 1.0,
        timestamp: new Date(),
      });
    }

    expect(proposal.votes.has('forged-sybil-0')).toBe(false);
    // propose() always seeds exactly one self-vote (voterId === own node id,
    // a legitimate voter by definition) — only the 5 forged votes must be rejected.
    expect(proposal.votes.size).toBe(1);
    expect(rejections.length).toBe(5);

    await gossip.shutdown();
  });

  it('[discriminating] handleVoteMessage (via wired transport) rejects an unregistered voterId arriving over gossip', async () => {
    const reg = new LocalTransportRegistry();
    const tA = new LocalTransport('a', { registry: reg });
    const tB = new LocalTransport('b', { registry: reg });

    const b = new GossipConsensus('b', { transport: tB, gossipIntervalMs: 1_000_000 });
    await b.initialize();
    b.addNode('real-peer');

    const proposal = await b.propose({ decision: 'remote-sybil-vote-test' });

    const rejections: unknown[] = [];
    b.on('vote.rejected', (e) => rejections.push(e));

    const forgedVoteGossip = {
      id: 'gm-forged-vote-1',
      type: 'vote' as const,
      senderId: 'a',
      version: 1,
      payload: { proposalId: proposal.id, vote: { voterId: 'forged-remote-sybil', approve: true, confidence: 1.0, timestamp: new Date() } },
      timestamp: new Date().toISOString(),
      ttl: 5,
      hops: 0,
      path: ['a'],
    };
    await tA.send('b', { type: 'gossip', payload: forgedVoteGossip });

    expect(proposal.votes.has('forged-remote-sybil')).toBe(false);
    // propose() always seeds exactly one self-vote for 'b' itself.
    expect(proposal.votes.size).toBe(1);
    expect(rejections.length).toBe(1);

    await b.shutdown();
    await tA.close();
    await tB.close();
  });

  it('[control] vote() still accepts a self-vote (voterId === own node id)', async () => {
    const gossip = new GossipConsensus('self-node', { gossipIntervalMs: 1_000_000 });
    await gossip.initialize();

    const proposal = await gossip.propose({ decision: 'self-vote-control' });
    await gossip.vote(proposal.id, { voterId: 'self-node', approve: true, confidence: 1.0, timestamp: new Date() });

    expect(proposal.votes.has('self-node')).toBe(true);
    await gossip.shutdown();
  });

  it('[control] vote() still accepts a voterId registered via addNode() (no regression)', async () => {
    const gossip = new GossipConsensus('a', { gossipIntervalMs: 1_000_000 });
    await gossip.initialize();
    gossip.addNode('voter-real');

    const proposal = await gossip.propose({ decision: 'legit-vote-control' });
    await gossip.vote(proposal.id, { voterId: 'voter-real', approve: true, confidence: 1.0, timestamp: new Date() });

    expect(proposal.votes.has('voter-real')).toBe(true);
    // propose()'s self-vote for 'a' plus the explicit vote for 'voter-real'.
    expect(proposal.votes.size).toBe(2);
    await gossip.shutdown();
  });

  it('[control] handleVoteMessage (via wired transport) still accepts a registered voterId', async () => {
    const reg = new LocalTransportRegistry();
    const tA = new LocalTransport('a', { registry: reg });
    const tB = new LocalTransport('b', { registry: reg });

    const b = new GossipConsensus('b', { transport: tB, gossipIntervalMs: 1_000_000 });
    await b.initialize();
    b.addNode('real-peer');

    const proposal = await b.propose({ decision: 'remote-legit-vote-control' });

    const legitVoteGossip = {
      id: 'gm-legit-vote-1',
      type: 'vote' as const,
      senderId: 'a',
      version: 1,
      payload: { proposalId: proposal.id, vote: { voterId: 'real-peer', approve: true, confidence: 1.0, timestamp: new Date() } },
      timestamp: new Date().toISOString(),
      ttl: 5,
      hops: 0,
      path: ['a'],
    };
    await tA.send('b', { type: 'gossip', payload: legitVoteGossip });

    expect(proposal.votes.has('real-peer')).toBe(true);

    await b.shutdown();
    await tA.close();
    await tB.close();
  });
});
