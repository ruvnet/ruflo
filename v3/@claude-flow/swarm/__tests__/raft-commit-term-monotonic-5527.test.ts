/**
 * Regression test (#5527): RaftConsensus.replicateToFollowers(entry)
 * advanced this.node.commitIndex and emitted 'log.committed' whenever a
 * replication quorum was reached, with no check that:
 *   (a) the node is still the 'leader' and still in entry.term — a reply
 *       for a stale term that resolves after a step-down must not commit, and
 *   (b) commitIndex only moves forward — two concurrent proposals settling
 *       out of index order must not regress it.
 *
 * replicateToFollowers() is private; these tests drive it directly via
 * `(raft as any)` (the same pattern raft-quorum-strict-majority-4458.test.ts
 * and the issue's own repro use for `(A as any).node...`), with zero peers
 * so `successCount + 1 >= majority` is trivially true and the race can be
 * reproduced deterministically without a transport mock.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { RaftConsensus, createRaftConsensus, type RaftLogEntry } from '../src/consensus/raft.js';

function entry(index: number, term: number): RaftLogEntry {
  return { index, term, command: `cmd-${index}`, timestamp: new Date() };
}

describe('Raft commit advancement is term-checked and monotonic (#5527)', () => {
  let raft: RaftConsensus | undefined;

  afterEach(async () => {
    await raft?.shutdown();
    raft = undefined;
  });

  it('Case B: a lower-index entry settling after a higher one must not regress commitIndex', async () => {
    raft = createRaftConsensus('A', { electionTimeoutMinMs: 60_000, electionTimeoutMaxMs: 60_000, heartbeatIntervalMs: 60_000 });
    const node = (raft as any).node;
    node.state = 'leader';
    node.currentTerm = 1;

    const commits: number[] = [];
    raft.on('log.committed', (ev: { index: number }) => commits.push(ev.index));

    // index 2 settles first (e.g. its peer replied faster), then index 1
    // settles — out of order, as the issue's Case B repro demonstrates.
    await (raft as any).replicateToFollowers(entry(2, 1));
    expect(node.commitIndex).toBe(2);

    await (raft as any).replicateToFollowers(entry(1, 1));

    // Must stay at 2 — a delayed lower-index commit must never regress it.
    expect(node.commitIndex).toBe(2);
    expect(commits).toEqual([2]);
  });

  it("Case A: a deposed follower's stale-term replication must not commit or emit", async () => {
    raft = createRaftConsensus('A', { electionTimeoutMinMs: 60_000, electionTimeoutMaxMs: 60_000, heartbeatIntervalMs: 60_000 });
    const node = (raft as any).node;
    node.state = 'leader';
    node.currentTerm = 1;

    const commits: number[] = [];
    raft.on('log.committed', (ev: { index: number }) => commits.push(ev.index));

    // A's Term-1 append-entries round was already in flight when it stepped
    // down to follower in Term 2 (e.g. it saw a higher-term RPC). The
    // delayed Term-1 replication promise now resolves.
    node.state = 'follower';
    node.currentTerm = 2;

    await (raft as any).replicateToFollowers(entry(1, 1));

    expect(node.commitIndex).toBe(0);
    expect(commits).toEqual([]);
  });

  it('control: a same-term leader still commits a higher index normally', async () => {
    raft = createRaftConsensus('A', { electionTimeoutMinMs: 60_000, electionTimeoutMaxMs: 60_000, heartbeatIntervalMs: 60_000 });
    const node = (raft as any).node;
    node.state = 'leader';
    node.currentTerm = 1;

    const commits: number[] = [];
    raft.on('log.committed', (ev: { index: number }) => commits.push(ev.index));

    await (raft as any).replicateToFollowers(entry(1, 1));
    expect(node.commitIndex).toBe(1);
    await (raft as any).replicateToFollowers(entry(2, 1));
    expect(node.commitIndex).toBe(2);
    expect(commits).toEqual([1, 2]);
  });
});
