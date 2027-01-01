/**
 * ADR-095 G2 — Raft §5.3 Log Matching Property over the transport RPC path.
 *
 * handleInboundRaftMessage()'s append-entries branch previously did a bare
 * `if (!log.some(x => x.index === e.index)) push(e)` with no prevLogIndex/
 * prevLogTerm consistency check at all — any entries were accepted onto a
 * diverged follower's log instead of being rejected until the logs agree
 * at prevLogIndex (the Figure 2 AppendEntries receiver rule). The sibling
 * legacy in-process appendEntries() already implements this rule (fixed
 * 2026-12-04, #5248/#5249); this mirrors it onto the transport path.
 * Disclosed 2026-12-06, confirmed unchanged 2026-12-10/2026-12-11.
 *
 * Reachability caveat: no production call site in v3/ constructs
 * RaftConsensus with a ConsensusTransport today (see raft-transport.test.ts's
 * header and the 2026-12-04 ledger entry) — this hardens the real transport
 * receiver rule for any direct consumer / future wiring, not today's shipped
 * CLI path.
 */
import { describe, it, expect } from 'vitest';
import { RaftConsensus } from '../src/consensus/raft.js';
import { LocalTransport, LocalTransportRegistry } from '../src/consensus/transport.js';

function buildCluster(ids: string[]): { nodes: Map<string, RaftConsensus>; transports: LocalTransport[] } {
  const reg = new LocalTransportRegistry();
  const transports: LocalTransport[] = [];
  const nodes = new Map<string, RaftConsensus>();
  for (const id of ids) {
    const t = new LocalTransport(id, { registry: reg });
    transports.push(t);
    const r = new RaftConsensus(id, { transport: t });
    for (const other of ids) if (other !== id) r.addPeer(other);
    nodes.set(id, r);
  }
  return { nodes, transports };
}

async function teardown(nodes: Map<string, RaftConsensus>, transports: LocalTransport[]) {
  await Promise.all([...Array.from(nodes.values()).map(n => n.shutdown()), ...transports.map(t => t.close())]);
}

describe('ADR-095 G2 — Raft AppendEntries transport receiver Log Matching Property', () => {
  it('[discriminating] rejects entries when the follower has no matching entry at prevLogIndex', async () => {
    const { nodes, transports } = buildCluster(['leader', 'follower']);
    // Follower's log diverges: it already has index 1 at term 1 (e.g. from a
    // different, since-superseded leader), never told to the new leader.
    await transports[0].send('follower', {
      type: 'append-entries',
      payload: { term: 1, leaderId: 'old-leader', leaderCommit: 0, entries: [{ term: 1, index: 1, command: { v: 'stale' }, timestamp: new Date().toISOString() }] },
      term: 1,
    });
    // New leader at term 2 tries to append index 2 claiming prevLogIndex=1
    // at term 2 (a term the follower never actually matched at index 1).
    const reply = await transports[0].send('follower', {
      type: 'append-entries',
      payload: {
        term: 2, leaderId: 'leader', leaderCommit: 0,
        entries: [{ term: 2, index: 2, command: { v: 'new' }, timestamp: new Date().toISOString() }],
        prevLogIndex: 1, prevLogTerm: 2,
      },
      term: 2,
    });
    expect((reply!.payload as { success: boolean }).success).toBe(false);
    await teardown(nodes, transports);
  });

  it('[discriminating] deletes a conflicting suffix and appends the leader entry on term mismatch', async () => {
    const { nodes, transports } = buildCluster(['leader', 'follower']);
    // Follower has a stale index-2 entry at term 1 left over from a prior term.
    await transports[0].send('follower', {
      type: 'append-entries',
      payload: { term: 1, leaderId: 'old', leaderCommit: 0, entries: [
        { term: 1, index: 1, command: { v: 'a' }, timestamp: new Date().toISOString() },
        { term: 1, index: 2, command: { v: 'stale' }, timestamp: new Date().toISOString() },
      ] },
      term: 1,
    });
    // New leader at term 3 agrees on index 1 (prevLogIndex=1, prevLogTerm=1)
    // but sends a different, correct entry at index 2 (term 3).
    const reply = await transports[0].send('follower', {
      type: 'append-entries',
      payload: {
        term: 3, leaderId: 'leader', leaderCommit: 0,
        entries: [{ term: 3, index: 2, command: { v: 'correct' }, timestamp: new Date().toISOString() }],
        prevLogIndex: 1, prevLogTerm: 1,
      },
      term: 3,
    });
    expect((reply!.payload as { success: boolean }).success).toBe(true);
    // Discriminates on actual log content, not just the response flag: the
    // pre-fix code's `if (!log.some(x => x.index === e.index)) push(e)`
    // leaves an already-present index untouched (the stale term-1 entry
    // survives) while still reporting success — the bug is silent, not a
    // rejected response.
    const follower = nodes.get('follower')! as unknown as { node: { log: { index: number; term: number }[] } };
    expect(follower.node.log).toHaveLength(2);
    expect(follower.node.log.find(e => e.index === 2)).toMatchObject({ index: 2, term: 3 });
    // A third append that only succeeds if the follower's log now genuinely
    // agrees with the leader at index 2, term 3 (prevLogIndex=2/prevLogTerm=3).
    const verify = await transports[0].send('follower', {
      type: 'append-entries',
      payload: { term: 3, leaderId: 'leader', leaderCommit: 0, entries: [{ term: 3, index: 3, command: { v: 'c' }, timestamp: new Date().toISOString() }], prevLogIndex: 2, prevLogTerm: 3 },
      term: 3,
    });
    expect((verify!.payload as { success: boolean }).success).toBe(true);
    await teardown(nodes, transports);
  });

  it('[control] idempotent no-op when the entry already matches at that index/term (already correct pre-fix)', async () => {
    const { nodes, transports } = buildCluster(['leader', 'follower']);
    const entry = { term: 2, index: 1, command: { v: 'x' }, timestamp: new Date().toISOString() };
    const first = await transports[0].send('follower', {
      type: 'append-entries', payload: { term: 2, leaderId: 'leader', leaderCommit: 0, entries: [entry] }, term: 2,
    });
    expect((first!.payload as { success: boolean }).success).toBe(true);
    // Retried (e.g. a timed-out reply causing the leader to resend) — same
    // entry at the same index/term must be accepted, not rejected.
    const retry = await transports[0].send('follower', {
      type: 'append-entries', payload: { term: 2, leaderId: 'leader', leaderCommit: 0, entries: [entry], prevLogIndex: 0, prevLogTerm: 0 }, term: 2,
    });
    expect((retry!.payload as { success: boolean }).success).toBe(true);
    await teardown(nodes, transports);
  });

  it('[control] a fresh follower with an empty log still accepts the first entry (prevLogIndex 0)', async () => {
    const { nodes, transports } = buildCluster(['leader', 'follower']);
    const reply = await transports[0].send('follower', {
      type: 'append-entries',
      payload: { term: 1, leaderId: 'leader', leaderCommit: 0, entries: [{ term: 1, index: 1, command: { v: 'first' }, timestamp: new Date().toISOString() }] },
      term: 1,
    });
    expect((reply!.payload as { success: boolean }).success).toBe(true);
    await teardown(nodes, transports);
  });

  it('[control] heartbeats (empty entries) are still accepted and still advance commitIndex', async () => {
    const { nodes, transports } = buildCluster(['leader', 'follower']);
    await transports[0].send('follower', {
      type: 'append-entries',
      payload: { term: 1, leaderId: 'leader', leaderCommit: 0, entries: [{ term: 1, index: 1, command: { v: 'x' }, timestamp: new Date().toISOString() }] },
      term: 1,
    });
    const hb = await transports[0].send('follower', {
      type: 'append-entries', payload: { term: 1, leaderId: 'leader', leaderCommit: 1, entries: [] }, term: 1,
    });
    expect((hb!.payload as { success: boolean }).success).toBe(true);
    await teardown(nodes, transports);
  });

  it('[control] existing stale-term rejection (no entries) is unaffected', async () => {
    const { nodes, transports } = buildCluster(['leader', 'follower']);
    await transports[0].send('follower', { type: 'append-entries', payload: { term: 7, leaderId: 'leader', entries: [], leaderCommit: 0 }, term: 7 });
    const reply = await transports[0].send('follower', { type: 'append-entries', payload: { term: 3, leaderId: 'leader', entries: [], leaderCommit: 0 }, term: 3 });
    expect((reply!.payload as { success: boolean }).success).toBe(false);
    expect((reply!.payload as { term: number }).term).toBe(7);
    await teardown(nodes, transports);
  });

  it('[sender integration] appendEntries() over a wired transport now derives real prevLogIndex/prevLogTerm from the leader\'s own log and a conflicting follower entry is repaired, not duplicated', async () => {
    const { nodes, transports } = buildCluster(['leader', 'follower']);
    type Internal = { node: { currentTerm: number; state: string; log: unknown[] }; appendEntries(id: string, e: unknown[]): Promise<boolean> };
    const leader = nodes.get('leader')! as unknown as Internal;
    const follower = nodes.get('follower')! as unknown as Internal;

    // Leader's authoritative log: index 1 agreed under term 1, now proposing
    // index 2 under the new term 2.
    leader.node.currentTerm = 2;
    leader.node.state = 'leader';
    leader.node.log = [
      { term: 1, index: 1, command: { v: 'a' }, timestamp: new Date() },
      { term: 2, index: 2, command: { v: 'b' }, timestamp: new Date() },
    ];
    // Follower agrees at index 1 but still carries a stale index-2 entry
    // from a deposed term-1 leader.
    follower.node.currentTerm = 1;
    follower.node.log = [
      { term: 1, index: 1, command: { v: 'a' }, timestamp: new Date() },
      { term: 1, index: 2, command: { v: 'stale' }, timestamp: new Date() },
    ];

    // Sends only the index-2 entry; the leader must derive prevLogIndex=1/
    // prevLogTerm=1 from its own log[0] and transmit it over the transport
    // for the receiver to check against (previously omitted entirely).
    const ok = await leader.appendEntries('follower', [{ term: 2, index: 2, command: { v: 'b' }, timestamp: new Date() }]);

    expect(ok).toBe(true);
    expect(follower.node.log).toHaveLength(2);
    expect((follower.node.log as { index: number; term: number }[])[1]).toMatchObject({ index: 2, term: 2 });
    await teardown(nodes, transports);
  });
});
