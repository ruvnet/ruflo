/**
 * ADR-095 G2 follow-up to #5248 / #5249 — Raft AppendEntries over a
 * ConsensusTransport.
 *
 * #5249 fixed the no-transport ("legacy in-process") path but deliberately
 * left the transport path alone. There the receiver appended any entry whose
 * index it did not already have: no prevLogIndex/prevLogTerm check, no
 * conflict truncation, and no bound on the commit index. A follower missing
 * an earlier entry got an index gap; a follower holding a conflicting stale
 * term kept it and silently dropped the leader's entry. The leader also never
 * retried a rejected append, so a behind follower could never catch up and
 * could prevent the cluster from committing.
 *
 * These tests drive the wire protocol directly, plus propose() end to end.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { RaftConsensus, type RaftLogEntry } from '../src/consensus/raft.js';
import { LocalTransport, LocalTransportRegistry } from '../src/consensus/transport.js';

const nodes: RaftConsensus[] = [];
const transports: LocalTransport[] = [];

afterEach(async () => {
  for (const r of nodes.splice(0)) await r.shutdown();
  for (const t of transports.splice(0)) await t.close();
});

/**
 * Build a transport-wired cluster. initialize() is intentionally not called:
 * these tests need no election/heartbeat timers and require deterministic
 * message ordering.
 */
function buildCluster(ids: string[]): Map<string, RaftConsensus> {
  const registry = new LocalTransportRegistry();
  const byId = new Map<string, RaftConsensus>();
  for (const id of ids) {
    const transport = new LocalTransport(id, { registry });
    transports.push(transport);
    const raft = new RaftConsensus(id, {
      transport,
      electionTimeoutMinMs: 60_000,
      electionTimeoutMaxMs: 60_000,
      heartbeatIntervalMs: 60_000,
    });
    for (const other of ids) if (other !== id) raft.addPeer(other);
    nodes.push(raft);
    byId.set(id, raft);
  }
  return byId;
}

function entry(term: number, index: number): RaftLogEntry {
  return { term, index, command: `op-${index}`, timestamp: new Date() };
}

interface RaftInternals {
  node: {
    log: RaftLogEntry[];
    commitIndex: number;
    currentTerm: number;
    state: string;
  };
  transport: LocalTransport;
  appendEntries(peerId: string, entries: RaftLogEntry[]): Promise<boolean>;
}

function internal(raft: RaftConsensus): RaftInternals {
  return raft as unknown as RaftInternals;
}

async function sendAppend(
  from: LocalTransport,
  to: string,
  payload: Record<string, unknown>,
  term: number,
): Promise<Record<string, unknown>> {
  const reply = await from.send(to, { type: 'append-entries', payload, term });
  return (reply?.payload ?? {}) as Record<string, unknown>;
}

describe('Raft AppendEntries over transport — §5.3 log matching', () => {
  it('rejects an append whose prevLogIndex is beyond the follower log instead of creating a gap', async () => {
    const cluster = buildCluster(['leader', 'follower']);
    const follower = internal(cluster.get('follower')!);

    const reply = await sendAppend(transports[0], 'follower', {
      term: 1,
      leaderId: 'leader',
      prevLogIndex: 2,
      prevLogTerm: 1,
      entries: [entry(1, 3)],
      leaderCommit: 0,
    }, 1);

    expect(reply.success).toBe(false);
    // The follower's last index is 0, so the first index it can accept is 1.
    expect(reply.conflictIndex).toBe(1);
    expect(follower.node.log).toHaveLength(0);
  });

  it('truncates a conflicting suffix instead of keeping the stale term', async () => {
    const cluster = buildCluster(['leader', 'follower']);
    const follower = internal(cluster.get('follower')!);
    follower.node.log = [entry(1, 1), entry(1, 2)];

    const reply = await sendAppend(transports[0], 'follower', {
      term: 2,
      leaderId: 'leader',
      prevLogIndex: 1,
      prevLogTerm: 1,
      entries: [entry(2, 2), entry(2, 3)],
      leaderCommit: 3,
    }, 2);

    expect(reply.success).toBe(true);
    expect(follower.node.log.map(e => [e.index, e.term])).toEqual([
      [1, 1],
      [2, 2],
      [3, 2],
    ]);
    expect(follower.node.commitIndex).toBe(3);
  });

  it('does not commit a stale suffix beyond the last index the RPC covered', async () => {
    const cluster = buildCluster(['leader', 'follower']);
    const follower = internal(cluster.get('follower')!);
    // Indexes 2 and 3 are leftovers from term 1; this RPC validates only
    // index 1 (empty entries, prevLogIndex 1).
    follower.node.log = [entry(1, 1), entry(1, 2), entry(1, 3)];

    const reply = await sendAppend(transports[0], 'follower', {
      term: 2,
      leaderId: 'leader',
      prevLogIndex: 1,
      prevLogTerm: 1,
      entries: [],
      leaderCommit: 3,
    }, 2);

    expect(reply.success).toBe(true);
    expect(follower.node.commitIndex).toBe(1);
  });

  it('is idempotent when a valid append is replayed', async () => {
    const cluster = buildCluster(['leader', 'follower']);
    const follower = internal(cluster.get('follower')!);
    follower.node.log = [entry(1, 1)];
    const payload = {
      term: 1,
      leaderId: 'leader',
      prevLogIndex: 1,
      prevLogTerm: 1,
      entries: [entry(1, 2)],
      leaderCommit: 2,
    };

    const first = await sendAppend(transports[0], 'follower', payload, 1);
    const second = await sendAppend(transports[0], 'follower', payload, 1);

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(follower.node.log).toHaveLength(2);
  });

  it('keeps accepting pre-log-matching payloads that omit the prev fields', async () => {
    // Mixed-version compatibility: an older sender does not send the prev
    // fields. New senders always do, so this is the only unvalidated path.
    const cluster = buildCluster(['leader', 'follower']);
    const follower = internal(cluster.get('follower')!);

    const reply = await sendAppend(transports[0], 'follower', {
      term: 1,
      leaderId: 'leader',
      entries: [entry(1, 1)],
      leaderCommit: 1,
    }, 1);

    expect(reply.success).toBe(true);
    expect(follower.node.log.map(e => [e.index, e.term])).toEqual([[1, 1]]);
  });

  it('sends prevLogIndex/prevLogTerm for entries and heartbeats', async () => {
    const cluster = buildCluster(['leader', 'follower']);
    const leader = internal(cluster.get('leader')!);
    leader.node.state = 'leader';
    leader.node.currentTerm = 3;
    leader.node.log = [entry(1, 1), entry(3, 2)];

    const sent: Array<Record<string, unknown>> = [];
    const transport = leader.transport;
    const original = transport.send.bind(transport);
    transport.send = (async (to: string, msg: Parameters<LocalTransport['send']>[1], timeoutMs?: number) => {
      sent.push(msg.payload as Record<string, unknown>);
      return original(to, msg, timeoutMs);
    }) as LocalTransport['send'];

    // Replicate an existing entry: its predecessor is index 1 / term 1.
    await leader.appendEntries('follower', [entry(3, 2)]);
    // Empty entries = heartbeat: the basis is the leader's last log entry.
    await leader.appendEntries('follower', []);

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ prevLogIndex: 1, prevLogTerm: 1 });
    expect(sent[1]).toMatchObject({ prevLogIndex: 2, prevLogTerm: 3 });
  });

  it('catches up a follower that is behind instead of leaving a gap', async () => {
    const cluster = buildCluster(['leader', 'follower']);
    const leaderNode = cluster.get('leader')!;
    const leader = internal(leaderNode);
    const follower = internal(cluster.get('follower')!);
    leader.node.state = 'leader';
    leader.node.currentTerm = 1;
    leader.node.log = [entry(1, 1)];
    leader.node.commitIndex = 1;

    const committed: number[] = [];
    leaderNode.on('log.committed', (e: { index: number }) => committed.push(e.index));

    await leaderNode.propose({ value: 'second' });

    expect(follower.node.log.map(e => [e.index, e.term])).toEqual([
      [1, 1],
      [2, 1],
    ]);
    expect(leader.node.commitIndex).toBe(2);
    expect(committed).toEqual([2]);
  });

  it('repairs a follower with a stale conflicting suffix using the conflict hint', async () => {
    const cluster = buildCluster(['leader', 'follower']);
    const leaderNode = cluster.get('leader')!;
    const leader = internal(leaderNode);
    const follower = internal(cluster.get('follower')!);
    leader.node.state = 'leader';
    leader.node.currentTerm = 2;
    leader.node.log = [entry(1, 1), entry(2, 2)];
    leader.node.commitIndex = 2;
    // Index 2 was written in term 1 by a deposed leader: same index,
    // different term. The leader's term-2 entry must replace it.
    follower.node.log = [entry(1, 1), entry(1, 2)];

    await leaderNode.propose({ value: 'third' });

    expect(follower.node.log.map(e => [e.index, e.term])).toEqual([
      [1, 1],
      [2, 2],
      [3, 2],
    ]);
    expect(leader.node.commitIndex).toBe(3);
  });

  it('backs off to the conflict index when the leader has no entry of that term', async () => {
    const cluster = buildCluster(['leader', 'follower']);
    const leaderNode = cluster.get('leader')!;
    const leader = internal(leaderNode);
    const follower = internal(cluster.get('follower')!);
    leader.node.state = 'leader';
    leader.node.currentTerm = 3;
    leader.node.log = [entry(1, 1), entry(3, 2)];
    leader.node.commitIndex = 2;
    // The follower's suffix is term 2, which never appears in the leader's
    // log. The receiver must report conflictIndex 2 with conflictTerm 2 so
    // the leader starts its resend at index 2 instead of stepping back one
    // index per round trip.
    follower.node.log = [entry(1, 1), entry(2, 2), entry(2, 3)];

    await leaderNode.propose({ value: 'fourth' });

    expect(follower.node.log.map(e => [e.index, e.term])).toEqual([
      [1, 1],
      [2, 3],
      [3, 3],
    ]);
    expect(leader.node.commitIndex).toBe(3);
  });
});
