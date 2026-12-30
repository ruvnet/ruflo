/**
 * Dream Cycle 2026-12-04 (swarm) —
 * RaftConsensus's no-transport "legacy in-process" appendEntries() path
 * (the production-reachable path: UnifiedSwarmCoordinator's single
 * ConsensusEngine never wires a real ConsensusTransport, confirmed by
 * direct inspection, same production-reachability finding as the sibling
 * requestVote() fix in raft-legacy-vote-safety.test.ts) did a bare
 * `peer.log.push(...entries)` with zero Raft §5.3 Log Matching Property
 * check (Ongaro & Ousterhout, USENIX ATC 2014, Figure 2's AppendEntries
 * receiver rules): no prevLogIndex/prevLogTerm consistency check, no
 * conflict detection/truncation, no idempotency guard. Disclosed
 * 2026-11-10, confirmed unchanged 2026-11-25.
 *
 * The three tests below are discriminating against the pre-fix code:
 * blind push corrupts the peer's log with duplicate/conflicting indices
 * (conflict + duplicate-call cases) or creates an index gap (missing
 * prevLog case), where the fixed code rejects or resolves correctly.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { createRaftConsensus, RaftConsensus, RaftLogEntry } from '../src/consensus/raft.js';

const instances: RaftConsensus[] = [];
afterEach(async () => {
  for (const r of instances.splice(0)) await r.shutdown();
});

/** Election timeouts long enough that the real timer never fires mid-test. */
function create(): RaftConsensus {
  const r = createRaftConsensus('leader', {
    electionTimeoutMinMs: 60_000,
    electionTimeoutMaxMs: 60_000,
    heartbeatIntervalMs: 60_000,
  });
  instances.push(r);
  return r;
}

function entry(term: number, index: number): RaftLogEntry {
  return { term, index, command: 'x', timestamp: new Date() };
}

type Internal = {
  peers: Map<string, any>;
  node: any;
  appendEntries(peerId: string, entries: RaftLogEntry[]): Promise<boolean>;
};

describe('RaftConsensus legacy (no-transport) appendEntries() log matching', () => {
  it('truncates a conflicting peer entry before appending instead of duplicating the index', async () => {
    const raft = create();
    await raft.initialize();
    raft.addPeer('peer-1');
    const internal = raft as unknown as Internal;

    // Leader and peer agree at index 1 (term 1).
    internal.node.log = [entry(1, 1)];
    const peer = internal.peers.get('peer-1');
    peer.currentTerm = 1;
    // Peer has a STALE entry at index 2 (term 1, left over from an old
    // term) that the leader's own log does not have; the leader is now
    // replicating its real index-2 entry at the new term 2.
    peer.log = [entry(1, 1), entry(1, 2)];
    internal.node.currentTerm = 2;

    const ok = await internal.appendEntries('peer-1', [entry(2, 2)]);

    expect(ok).toBe(true);
    // Exactly one entry at index 2 — the conflicting stale one was dropped,
    // not left duplicated alongside the leader's real entry.
    expect(peer.log.filter((e: RaftLogEntry) => e.index === 2)).toHaveLength(1);
    expect(peer.log).toHaveLength(2);
    expect(peer.log[1].term).toBe(2);
  });

  it('rejects an append when the peer is missing the entry at prevLogIndex (log gap)', async () => {
    const raft = create();
    await raft.initialize();
    raft.addPeer('peer-1');
    const internal = raft as unknown as Internal;

    internal.node.log = [entry(1, 1)];
    internal.node.currentTerm = 1;
    const peer = internal.peers.get('peer-1');
    peer.currentTerm = 1;
    peer.log = []; // peer never received index 1 — it is behind, not just empty by coincidence.

    const ok = await internal.appendEntries('peer-1', [entry(1, 2)]);

    expect(ok).toBe(false);
    // Peer's log must stay untouched — no index-2 entry with a missing index 1 beneath it.
    expect(peer.log).toHaveLength(0);
  });

  it('is idempotent against a duplicate (retried) append of the same entry', async () => {
    const raft = create();
    await raft.initialize();
    raft.addPeer('peer-1');
    const internal = raft as unknown as Internal;

    internal.node.log = [entry(1, 1)];
    internal.node.currentTerm = 1;
    const peer = internal.peers.get('peer-1');
    peer.currentTerm = 0;
    peer.log = [];

    const first = await internal.appendEntries('peer-1', [entry(1, 1)]);
    const second = await internal.appendEntries('peer-1', [entry(1, 1)]); // retried heartbeat/append

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(peer.log).toHaveLength(1); // not duplicated
  });

  it('control: a fresh peer accepts an in-order first entry normally', async () => {
    const raft = create();
    await raft.initialize();
    raft.addPeer('peer-1');
    const internal = raft as unknown as Internal;

    internal.node.log = [entry(1, 1)];
    internal.node.currentTerm = 1;
    const peer = internal.peers.get('peer-1');
    peer.currentTerm = 0;
    peer.log = [];

    const ok = await internal.appendEntries('peer-1', [entry(1, 1)]);

    expect(ok).toBe(true);
    expect(peer.log).toHaveLength(1);
    expect(peer.log[0].term).toBe(1);
    expect(peer.log[0].index).toBe(1);
  });

  it('control: a heartbeat (empty entries) still succeeds and leaves the peer log untouched', async () => {
    const raft = create();
    await raft.initialize();
    raft.addPeer('peer-1');
    const internal = raft as unknown as Internal;

    const peer = internal.peers.get('peer-1');
    peer.currentTerm = 0;
    peer.log = [entry(1, 1)];

    const ok = await internal.appendEntries('peer-1', []);

    expect(ok).toBe(true);
    expect(peer.log).toHaveLength(1);
  });

  it('control: end-to-end propose() still replicates and commits normally when peers are in sync', async () => {
    const raft = create();
    await raft.initialize();
    raft.addPeer('peer-1');
    raft.addPeer('peer-2');
    const internal = raft as unknown as Internal;
    internal.node.state = 'leader';

    const committed: number[] = [];
    raft.on('log.committed', (e: { index: number }) => committed.push(e.index));

    const proposal = await raft.propose({ value: 'test' });

    expect(proposal.status).toBe('pending');
    expect(committed).toEqual([1]); // 1 leader self-vote + 2 peer appends >= majority(3) = 3
  });

  it('peers added after a proposal catch up and later proposals still commit', async () => {
    const raft = create();
    await raft.initialize();
    const internal = raft as unknown as Internal;
    internal.node.state = 'leader';
    internal.node.currentTerm = 1;

    const committed: number[] = [];
    raft.on('log.committed', (e: { index: number }) => committed.push(e.index));

    await raft.propose({ value: 'first' }); // single-node cluster: commits alone
    raft.addPeer('late-1');
    raft.addPeer('late-2');
    await raft.propose({ value: 'second' });
    await raft.propose({ value: 'third' });

    const indices = (id: string) => internal.peers.get(id).log.map((e: RaftLogEntry) => e.index);
    expect(indices('late-1')).toEqual([1, 2, 3]);
    expect(indices('late-2')).toEqual([1, 2, 3]);
    expect(internal.node.commitIndex).toBe(3);
    expect(committed).toEqual([1, 2, 3]);
  });

  it('a peer holding a stale entry from an older term is repaired on the next proposal', async () => {
    const raft = create();
    await raft.initialize();
    raft.addPeer('peer-1');
    const internal = raft as unknown as Internal;
    internal.node.state = 'leader';
    internal.node.currentTerm = 2;
    internal.node.log = [entry(1, 1), entry(2, 2)];
    const peer = internal.peers.get('peer-1');
    peer.currentTerm = 1;
    peer.log = [entry(1, 1), entry(1, 2)]; // index 2 written in term 1 by a deposed leader

    await raft.propose({ value: 'next' });

    expect(peer.log.map((e: RaftLogEntry) => [e.index, e.term])).toEqual([[1, 1], [2, 2], [3, 2]]);
    expect(internal.node.commitIndex).toBe(3);
  });
});
