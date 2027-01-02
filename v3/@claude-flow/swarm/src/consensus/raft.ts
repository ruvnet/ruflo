/**
 * V3 Raft Consensus Implementation
 * Leader election and log replication for distributed coordination
 */

import { EventEmitter } from 'events';
import type { ConsensusTransport, ConsensusMessage, ConsensusReply } from './transport.js';
import {
  ConsensusProposal,
  ConsensusVote,
  ConsensusResult,
  ConsensusConfig,
  SWARM_CONSTANTS,
} from '../types.js';

export type RaftState = 'follower' | 'candidate' | 'leader';

export interface RaftNode {
  id: string;
  state: RaftState;
  currentTerm: number;
  votedFor?: string;
  log: RaftLogEntry[];
  commitIndex: number;
  lastApplied: number;
}

export interface RaftLogEntry {
  term: number;
  index: number;
  command: unknown;
  timestamp: Date;
}

/** AppendEntries reply payload (Raft §5.3). The conflict hints let a leader back off. */
interface AppendEntriesReplyPayload {
  term?: number;
  success?: boolean;
  lastLogIndex?: number;
  conflictIndex?: number;
  conflictTerm?: number;
}

type TransportAppendOutcome =
  | { status: 'success'; reply: AppendEntriesReplyPayload }
  | { status: 'rejected'; reply: AppendEntriesReplyPayload }
  | { status: 'unreachable' }
  | { status: 'stepped-down' };

export interface RaftConfig extends Partial<ConsensusConfig> {
  electionTimeoutMinMs?: number;
  electionTimeoutMaxMs?: number;
  heartbeatIntervalMs?: number;
  /**
   * ADR-095 G2 — optional pluggable transport. When set, RequestVote and
   * AppendEntries RPCs go over it (request-response) and this node also
   * answers inbound RequestVote / AppendEntries from peers using proper
   * Raft receiver rules (term comparison, vote-once-per-term, log-up-to-date
   * check). When unset, behavior is unchanged: the legacy in-process path
   * mutates the local `peers` map directly (single-process).
   */
  transport?: ConsensusTransport;
}

export class RaftConsensus extends EventEmitter {
  private config: RaftConfig;
  private node: RaftNode;
  private peers: Map<string, RaftNode> = new Map();
  private proposals: Map<string, ConsensusProposal> = new Map();
  private electionTimeout?: NodeJS.Timeout;
  private heartbeatInterval?: NodeJS.Timeout;
  private leaderId?: string;
  private stopped = false;
  private proposalCounter: number = 0;
  private readonly transport?: ConsensusTransport;

  constructor(nodeId: string, config: RaftConfig = {}) {
    super();
    // awaitConsensus() adds one 'consensus.achieved' listener per in-flight
    // proposal; uncap so concurrent proposals don't trip MaxListenersExceededWarning.
    this.setMaxListeners(0);
    this.config = {
      threshold: config.threshold ?? SWARM_CONSTANTS.DEFAULT_CONSENSUS_THRESHOLD,
      timeoutMs: config.timeoutMs ?? SWARM_CONSTANTS.DEFAULT_CONSENSUS_TIMEOUT_MS,
      maxRounds: config.maxRounds ?? 10,
      requireQuorum: config.requireQuorum ?? true,
      electionTimeoutMinMs: config.electionTimeoutMinMs ?? 150,
      electionTimeoutMaxMs: config.electionTimeoutMaxMs ?? 300,
      heartbeatIntervalMs: config.heartbeatIntervalMs ?? 50,
      transport: config.transport,
    };
    this.transport = config.transport;

    this.node = {
      id: nodeId,
      state: 'follower',
      currentTerm: 0,
      log: [],
      commitIndex: 0,
      lastApplied: 0,
    };

    if (this.transport) {
      this.transport.onMessage(async (msg: ConsensusMessage) => this.handleInboundRaftMessage(msg));
    }
  }

  /** Index/term of the last entry in this node's log (Raft "up-to-date" comparison). */
  private lastLogInfo(): { index: number; term: number } {
    const last = this.node.log[this.node.log.length - 1];
    return last ? { index: last.index, term: last.term } : { index: 0, term: 0 };
  }

  /**
   * ADR-095 G2 — Raft receiver. Answers inbound RequestVote / AppendEntries
   * with proper Raft rules. Returns the RPC response the transport relays
   * back to the caller (the transport's `send` resolves with it).
   */
  private async handleInboundRaftMessage(msg: ConsensusMessage): Promise<ConsensusMessage | void> {
    const p = (msg.payload ?? {}) as Record<string, unknown>;
    const term = typeof p.term === 'number' ? p.term : 0;

    // AppendEntries handles both higher and equal terms below.
    if (msg.type !== 'append-entries' && term > this.node.currentTerm) {
      this.becomeFollower(term);
    }

    if (msg.type === 'request-vote') {
      const candidateId = String(p.candidateId ?? msg.from);
      const candLastIndex = typeof p.lastLogIndex === 'number' ? p.lastLogIndex : 0;
      const candLastTerm = typeof p.lastLogTerm === 'number' ? p.lastLogTerm : 0;
      const my = this.lastLogInfo();
      const logOk = candLastTerm > my.term || (candLastTerm === my.term && candLastIndex >= my.index);
      const termOk = term >= this.node.currentTerm;
      const notVotedOrSame = this.node.votedFor === undefined || this.node.votedFor === candidateId;
      const granted = termOk && notVotedOrSame && logOk;
      if (granted) {
        this.node.votedFor = candidateId;
        this.resetElectionTimeout();
      }
      return { type: 'vote-response', from: this.node.id, to: msg.from, payload: { term: this.node.currentTerm, granted }, term: this.node.currentTerm };
    }

    if (msg.type === 'append-entries') {
      // §5.2/5.3 — reject if leader's term is stale.
      if (term < this.node.currentTerm) {
        return this.appendEntriesReply(msg.from, false, { lastLogIndex: this.lastLogInfo().index });
      }
      // Valid leader heartbeat/append → become/stay follower, reset election timer.
      this.becomeFollower(term, String(p.leaderId ?? msg.from));
      const entries = Array.isArray(p.entries) ? (p.entries as RaftLogEntry[]) : [];
      const leaderCommit = typeof p.leaderCommit === 'number' ? p.leaderCommit : this.node.commitIndex;

      // Mixed-version compatibility: a pre-log-matching sender omits the
      // prev fields. Keep its old append-by-index behavior; senders in this
      // class always include them, so the checks below are the live path.
      if (typeof p.prevLogIndex !== 'number') {
        for (const e of entries) {
          if (!this.node.log.some(x => x.index === e.index)) this.node.log.push(e);
        }
        if (leaderCommit > this.node.commitIndex) {
          this.node.commitIndex = Math.min(leaderCommit, this.lastLogInfo().index);
        }
        return this.appendEntriesReply(msg.from, true);
      }

      const prevLogIndex = p.prevLogIndex;
      const prevLogTerm = typeof p.prevLogTerm === 'number' ? p.prevLogTerm : -1;
      const lastLogIndex = this.lastLogInfo().index;

      if (!Number.isInteger(prevLogIndex) || prevLogIndex < 0) {
        return this.appendEntriesReply(msg.from, false, { lastLogIndex });
      }

      // Figure 2: the follower must have the leader's entry at
      // prevLogIndex/prevLogTerm before anything is appended. A follower
      // that is behind (or whose log has a gap) rejects; it must never
      // accept a suffix that leaves a hole beneath it.
      if (prevLogIndex > lastLogIndex) {
        return this.appendEntriesReply(msg.from, false, {
          lastLogIndex,
          conflictIndex: lastLogIndex + 1,
        });
      }
      if (prevLogIndex > 0) {
        const prev = this.node.log.find(e => e.index === prevLogIndex);
        if (!prev || prev.term !== prevLogTerm) {
          // §5.3 optimization: report the first index of the follower's
          // conflicting term so the leader can skip its whole run of that
          // term instead of backing up one entry at a time.
          const conflictTerm = prev?.term;
          let conflictIndex = lastLogIndex + 1;
          if (prev && conflictTerm !== undefined) {
            conflictIndex = prevLogIndex;
            while (conflictIndex > 1) {
              const before = this.node.log.find(e => e.index === conflictIndex - 1);
              if (!before || before.term !== conflictTerm) break;
              conflictIndex--;
            }
          }
          return this.appendEntriesReply(msg.from, false, {
            lastLogIndex,
            ...(conflictTerm !== undefined ? { conflictTerm } : {}),
            conflictIndex,
          });
        }
      }

      // The entries must be the contiguous suffix that follows
      // prevLogIndex; anything else is malformed and is refused untouched.
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].index !== prevLogIndex + i + 1) {
          return this.appendEntriesReply(msg.from, false, { lastLogIndex });
        }
      }

      // Delete a conflicting suffix, then append. Same index + same term is
      // an identical entry (Log Matching), so retried RPCs are idempotent.
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const existing = this.node.log.findIndex(x => x.index === e.index);
        if (existing === -1) {
          this.node.log.push(e);
          continue;
        }
        if (this.node.log[existing].term === e.term) continue;
        this.node.log.splice(existing);
        this.node.log.push(...entries.slice(i));
        break;
      }

      // Commit only through the last index this RPC actually covered. The
      // follower can still hold a divergent suffix beyond it (for example
      // after a legacy gap); leaderCommit alone is not evidence that those
      // entries match the leader's log.
      if (leaderCommit > this.node.commitIndex) {
        const lastCoveredIndex = entries.length > 0 ? entries[entries.length - 1].index : prevLogIndex;
        this.node.commitIndex = Math.min(leaderCommit, lastCoveredIndex);
      }
      return this.appendEntriesReply(msg.from, true, { lastLogIndex: this.lastLogInfo().index });
    }
    return;
  }

  private appendEntriesReply(
    to: string | undefined,
    success: boolean,
    extra: Partial<AppendEntriesReplyPayload> = {},
  ): ConsensusMessage {
    return {
      type: 'append-entries-response',
      from: this.node.id,
      to,
      payload: { term: this.node.currentTerm, success, ...extra },
      term: this.node.currentTerm,
    };
  }

  async initialize(): Promise<void> {
    this.stopped = false;
    this.resetElectionTimeout();
    this.emit('initialized', { nodeId: this.node.id });
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    this.becomeFollower(this.node.currentTerm);
    if (this.electionTimeout) {
      clearTimeout(this.electionTimeout);
    }
    this.emit('shutdown');
  }

  addPeer(peerId: string): void {
    this.peers.set(peerId, {
      id: peerId,
      state: 'follower',
      currentTerm: 0,
      log: [],
      commitIndex: 0,
      lastApplied: 0,
    });
  }

  removePeer(peerId: string): void {
    this.peers.delete(peerId);
  }

  async propose(
    value: unknown,
    weights?: Map<string, number>
  ): Promise<ConsensusProposal> {
    if (this.node.state !== 'leader') {
      throw new Error('Only leader can propose values');
    }

    this.proposalCounter++;
    const proposalId = `raft_${this.node.id}_${this.proposalCounter}`;

    const proposal: ConsensusProposal = {
      id: proposalId,
      proposerId: this.node.id,
      value,
      term: this.node.currentTerm,
      timestamp: new Date(),
      votes: new Map(),
      status: 'pending',
      weights,
    };

    // Add to local log
    const logEntry: RaftLogEntry = {
      term: this.node.currentTerm,
      index: this.node.log.length + 1,
      command: { proposalId, value },
      timestamp: new Date(),
    };
    this.node.log.push(logEntry);

    this.proposals.set(proposalId, proposal);

    // Leader votes for itself
    proposal.votes.set(this.node.id, {
      voterId: this.node.id,
      approve: true,
      confidence: 1.0,
      timestamp: new Date(),
    });

    // Replicate to followers
    await this.replicateToFollowers(logEntry);

    return proposal;
  }

  // Dream Cycle 2026-12-29 (swarm): mirrors gossip.ts's isKnownVoter() guard
  // (#5396). checkConsensus()'s quorum is sized from this.peers.size + 1, but
  // vote() previously folded in any caller-supplied vote.voterId unchecked —
  // a caller could fabricate an unbounded number of distinct unregistered
  // voterIds to push approvingWeight past quorum regardless of what real
  // peers decided. Does not verify the transport-level sender of an inbound
  // message (a separate, deeper gap, disclosed not fixed here); only closes
  // the narrower gap where voterId was never checked against any known
  // identity at all.
  private isKnownVoter(voterId: string): boolean {
    return voterId === this.node.id || this.peers.has(voterId);
  }

  async vote(proposalId: string, vote: ConsensusVote): Promise<void> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      throw new Error(`Proposal ${proposalId} not found`);
    }

    if (proposal.status !== 'pending') {
      return;
    }

    if (!this.isKnownVoter(vote.voterId)) {
      this.emit('vote.rejected', { proposalId, voterId: vote.voterId, reason: 'unknown-voter' });
      return;
    }

    proposal.votes.set(vote.voterId, vote);

    // Check if we have consensus
    await this.checkConsensus(proposalId);
  }

  async awaitConsensus(proposalId: string): Promise<ConsensusResult> {
    const startTime = Date.now();

    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      throw new Error(`Proposal ${proposalId} not found`);
    }

    if (proposal.status !== 'pending') {
      return this.createResult(proposal, Date.now() - startTime);
    }

    // Resolve from the 'consensus.achieved' event checkConsensus() already emits
    // on every accept/reject transition, instead of polling this.proposals on a
    // setInterval (see sibling fixes: UnifiedSwarmCoordinator#3378, MessageBus#3563).
    return new Promise(resolve => {
      const onAchieved = (event: { proposalId: string }): void => {
        if (event.proposalId !== proposalId) return;
        clearTimeout(timer);
        this.off('consensus.achieved', onAchieved);
        resolve(this.createResult(this.proposals.get(proposalId) ?? proposal, Date.now() - startTime));
      };

      const timer = setTimeout(() => {
        this.off('consensus.achieved', onAchieved);
        proposal.status = 'expired';
        resolve(this.createResult(proposal, Date.now() - startTime));
      }, this.config.timeoutMs ?? 30000);

      this.on('consensus.achieved', onAchieved);
    });
  }

  getState(): RaftState {
    return this.node.state;
  }

  getTerm(): number {
    return this.node.currentTerm;
  }

  isLeader(): boolean {
    return this.node.state === 'leader';
  }

  getLeaderId(): string | undefined {
    if (this.node.state === 'leader') {
      return this.node.id;
    }
    return this.leaderId ?? this.node.votedFor;
  }

  // ===== PRIVATE METHODS =====

  private resetElectionTimeout(): void {
    if (this.stopped) return;
    if (this.electionTimeout) {
      clearTimeout(this.electionTimeout);
    }

    const timeout = this.randomElectionTimeout();
    this.electionTimeout = setTimeout(() => {
      this.startElection();
    }, timeout);
  }

  private randomElectionTimeout(): number {
    const min = this.config.electionTimeoutMinMs ?? 150;
    const max = this.config.electionTimeoutMaxMs ?? 300;
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  private async startElection(): Promise<void> {
    this.node.state = 'candidate';
    this.leaderId = undefined;
    const term = ++this.node.currentTerm;
    this.node.votedFor = this.node.id;

    this.emit('election.started', {
      term: this.node.currentTerm,
      candidateId: this.node.id
    });

    // Vote for self
    let votesReceived = 1;
    const votesNeeded = Math.floor((this.peers.size + 1) / 2) + 1;

    // Request votes from peers
    for (const peerId of this.peers.keys()) {
      const granted = await this.requestVote(peerId);
      // A reply or an inbound RPC may have ended this election during the await.
      if (this.node.state !== 'candidate' || this.node.currentTerm !== term) return;
      if (granted) {
        votesReceived++;
      }

      if (votesReceived >= votesNeeded) {
        this.becomeLeader();
        return;
      }
    }

    // Election failed, reset to follower
    this.becomeFollower(term);
  }

  private async requestVote(peerId: string): Promise<boolean> {
    // ADR-095 G2 — over the transport when wired: real RequestVote RPC.
    if (this.transport) {
      const my = this.lastLogInfo();
      try {
        const reply = await this.transport.send(peerId, {
          type: 'request-vote',
          payload: { term: this.node.currentTerm, candidateId: this.node.id, lastLogIndex: my.index, lastLogTerm: my.term },
          term: this.node.currentTerm,
        });
        const rp = (reply?.payload ?? {}) as Record<string, unknown>;
        // §5.1 — if the responder's term is higher, step down.
        if (typeof rp.term === 'number' && rp.term > this.node.currentTerm) {
          this.becomeFollower(rp.term);
          return false;
        }
        return rp.granted === true;
      } catch {
        return false; // unreachable peer / timeout — counts as no vote.
      }
    }

    // Legacy in-process path — mutates the local fake peer state. Applies the
    // same §5.2/§5.4 receiver rules as the transport path above and
    // handleInboundRaftMessage()'s request-vote branch: adopt a higher term
    // (resetting votedFor per §5.1), then grant only if not already voted
    // this term for someone else AND the candidate's log is at least as
    // up-to-date as the peer's. A bare term comparison with no vote-once or
    // log check (the prior behavior) lets a stale-log candidate win votes
    // from a peer that already voted, or whose log is ahead, once enough
    // failed elections have bumped currentTerm — a real Leader Completeness
    // safety violation, not just a test-mode shortcut (#4902-class finding).
    const peer = this.peers.get(peerId);
    if (!peer) return false;
    if (this.node.currentTerm > peer.currentTerm) {
      peer.votedFor = undefined;
      peer.currentTerm = this.node.currentTerm;
    }
    const termOk = this.node.currentTerm >= peer.currentTerm;
    const notVotedOrSame = peer.votedFor === undefined || peer.votedFor === this.node.id;
    const peerLast = peer.log[peer.log.length - 1];
    const peerLastIndex = peerLast ? peerLast.index : 0;
    const peerLastTerm = peerLast ? peerLast.term : 0;
    const my = this.lastLogInfo();
    const logOk = my.term > peerLastTerm || (my.term === peerLastTerm && my.index >= peerLastIndex);
    const granted = termOk && notVotedOrSame && logOk;
    if (granted) {
      peer.votedFor = this.node.id;
    }
    return granted;
  }

  private becomeFollower(term: number, leaderId?: string): void {
    // A same-term AppendEntries must not let us vote twice.
    if (term > this.node.currentTerm) {
      this.node.currentTerm = term;
      this.node.votedFor = undefined;
    }
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = undefined;
    }
    // Leaders cancelled their election timeout and candidates already fired it.
    // A higher-term reply may be the last message we receive.
    if (this.node.state !== 'follower' || leaderId !== undefined) this.resetElectionTimeout();
    this.node.state = 'follower';
    this.leaderId = leaderId;
  }

  private becomeLeader(): void {
    this.node.state = 'leader';

    if (this.electionTimeout) {
      clearTimeout(this.electionTimeout);
    }

    // Start sending heartbeats
    this.heartbeatInterval = setInterval(() => {
      this.sendHeartbeats();
    }, this.config.heartbeatIntervalMs ?? 50);

    this.emit('leader.elected', {
      term: this.node.currentTerm,
      leaderId: this.node.id
    });
  }

  private async sendHeartbeats(): Promise<void> {
    const term = this.node.currentTerm;
    for (const peerId of this.peers.keys()) {
      // Clearing the interval doesn't stop a round already awaiting a peer.
      if (!this.isLeader() || this.node.currentTerm !== term) return;
      await this.appendEntries(peerId, []);
    }
  }

  private async appendEntries(peerId: string, entries: RaftLogEntry[]): Promise<boolean> {
    // ADR-095 G2 — over the transport when wired: real AppendEntries RPC.
    if (this.transport) {
      // The receiver validates the entry immediately before the new suffix:
      // the leader's term at that index. A heartbeat has no entries and its
      // basis is the leader's last log entry; a follower that is behind
      // rejects it, and sendHeartbeats() does not consume the result.
      const prev = entries.length > 0
        ? { index: entries[0].index - 1, term: this.entryTermAt(entries[0].index - 1) }
        : this.lastLogInfo();
      const outcome = await this.sendTransportAppendEntries(peerId, entries, prev.index, prev.term);
      return outcome.status === 'success';
    }

    // Legacy in-process path — the only path real swarms exercise (no
    // production call site ever wires a ConsensusTransport; see the
    // requestVote() comment above). Previously did a bare `peer.log.push(
    // ...entries)` with no Raft §5.3 Log Matching Property check at all:
    // no prevLogIndex/prevLogTerm consistency check, no conflict detection,
    // no idempotency guard. A peer whose log had diverged (e.g. a stale
    // entry left over from a different term) would get new entries pushed
    // on top of it, producing a corrupted log with duplicate/conflicting
    // indices, rather than the Figure 2 AppendEntries receiver rule
    // (reject until the logs match at prevLogIndex, then delete the
    // conflicting suffix before appending) — a real Leader Completeness/
    // Log Matching violation, not just a test-mode shortcut. Disclosed
    // 2026-11-10, confirmed unchanged 2026-11-25.
    const peer = this.peers.get(peerId);
    if (!peer) return false;
    if (this.node.currentTerm < peer.currentTerm) return false;
    peer.currentTerm = this.node.currentTerm;
    peer.state = 'follower';

    if (entries.length === 0) {
      // Heartbeat: nothing to append, nothing that can conflict, so this
      // intentionally skips the log-matching check below. Safe today only
      // because sendHeartbeats() discards this return value — it is never
      // used to infer peer health or count toward majority. If a future
      // caller ever consumes it for that, a diverged peer's heartbeat would
      // report "success" without that caller detecting the divergence.
      return true;
    }

    // prevLogIndex is the entry immediately preceding the first new one.
    // The peer's log must already agree with the leader's at that index
    // (same term) before we touch it — otherwise the peer has diverged and
    // must be rejected rather than corrupted.
    const prevIndex = entries[0].index - 1;
    if (prevIndex > 0) {
      const leaderPrev = this.node.log.find(e => e.index === prevIndex);
      const peerPrev = peer.log.find(e => e.index === prevIndex);
      if (!leaderPrev || !peerPrev || peerPrev.term !== leaderPrev.term) {
        return false;
      }
    }

    for (const e of entries) {
      const existingIdx = peer.log.findIndex(x => x.index === e.index);
      if (existingIdx === -1) {
        peer.log.push(e);
      } else if (peer.log[existingIdx].term !== e.term) {
        // Conflicting entry at this index (a stale leftover from a
        // different term): delete it and everything after, then append
        // the leader's entry — Figure 2's delete-conflicting-suffix rule.
        peer.log.splice(existingIdx);
        peer.log.push(e);
      }
      // else: identical entry already present at this index — idempotent
      // no-op, guards against duplication if appendEntries is ever retried.
    }
    return true;
  }

  /** Term of this node's log entry at `index`; 0 for the empty prefix. */
  private entryTermAt(index: number): number {
    if (index <= 0) return 0;
    return this.node.log.find(e => e.index === index)?.term ?? -1;
  }

  private async sendTransportAppendEntries(
    peerId: string,
    entries: RaftLogEntry[],
    prevLogIndex: number,
    prevLogTerm: number,
  ): Promise<TransportAppendOutcome> {
    let reply: ConsensusReply;
    try {
      reply = await this.transport!.send(peerId, {
        type: 'append-entries',
        payload: {
          term: this.node.currentTerm,
          leaderId: this.node.id,
          prevLogIndex,
          prevLogTerm,
          entries,
          leaderCommit: this.node.commitIndex,
        },
        term: this.node.currentTerm,
      });
    } catch {
      return { status: 'unreachable' };
    }
    const rp = (reply?.payload ?? {}) as AppendEntriesReplyPayload;
    // §5.1 — a responder with a higher term makes us a follower.
    if (typeof rp.term === 'number' && rp.term > this.node.currentTerm) {
      this.becomeFollower(rp.term);
      return { status: 'stepped-down' };
    }
    return rp.success === true
      ? { status: 'success', reply: rp }
      : { status: 'rejected', reply: rp };
  }

  /**
   * After a transport AppendEntries rejection, back the follower up to the
   * last index its log and ours agree on, then resend the missing suffix.
   *
   * Raft's leader normally keeps a per-peer nextIndex; this class does not.
   * The follower's §5.3 conflict hints make the same back-off possible in
   * one bounded loop, with no per-peer state to keep in sync. Without it, a
   * follower that was down (or added after an earlier proposal) rejects
   * every new entry forever and can stop the cluster from committing.
   */
  private async catchUpTransportPeer(
    peerId: string,
    targetIndex: number,
    rejection: AppendEntriesReplyPayload,
  ): Promise<boolean> {
    let nextIndex = this.nextIndexFromRejection(rejection, targetIndex);
    for (let attempt = 0; attempt <= this.node.log.length; attempt++) {
      const prevLogIndex = nextIndex - 1;
      const entries = this.node.log.filter(e => e.index >= nextIndex && e.index <= targetIndex);
      if (entries.length === 0) return false;
      const outcome = await this.sendTransportAppendEntries(
        peerId,
        entries,
        prevLogIndex,
        this.entryTermAt(prevLogIndex),
      );
      if (outcome.status === 'success') return true;
      if (outcome.status !== 'rejected') return false;
      const next = this.nextIndexFromRejection(outcome.reply, nextIndex);
      // Every retry must start strictly earlier, or this cannot terminate.
      if (next >= nextIndex) return false;
      nextIndex = next;
    }
    return false;
  }

  /** §5.3 leader back-off: the next index to try, strictly before `currentNextIndex`. */
  private nextIndexFromRejection(
    reply: AppendEntriesReplyPayload,
    currentNextIndex: number,
  ): number {
    const conflictTerm = typeof reply.conflictTerm === 'number' ? reply.conflictTerm : undefined;
    const conflictIndex = typeof reply.conflictIndex === 'number' ? reply.conflictIndex : undefined;
    let next = 1;
    if (conflictTerm !== undefined) {
      // If the leader has that term, skip its whole run; otherwise start at
      // the first index the follower reported for the conflicting term.
      let lastWithTerm = 0;
      for (const e of this.node.log) {
        if (e.term === conflictTerm) lastWithTerm = e.index;
      }
      if (lastWithTerm > 0) next = lastWithTerm + 1;
      else if (conflictIndex !== undefined) next = conflictIndex;
    } else if (conflictIndex !== undefined) {
      next = conflictIndex;
    } else if (typeof reply.lastLogIndex === 'number') {
      next = reply.lastLogIndex + 1;
    }
    // A hint that does not move backwards cannot make progress (for example
    // a malformed reply); step back one entry instead.
    if (next >= currentNextIndex) next = currentNextIndex - 1;
    return Math.max(1, next);
  }

  private async replicateToFollowers(entry: RaftLogEntry): Promise<void> {
    const replicationPromises = Array.from(this.peers.keys()).map(
      peerId => this.replicateToPeer(peerId, entry)
    );

    const results = await Promise.allSettled(replicationPromises);
    const successCount = results.filter(
      r => r.status === 'fulfilled' && r.value
    ).length;

    // Check if majority replicated. #5527 — a leader that stepped down (or
    // advanced term) while this replication was in flight must not advance
    // commitIndex for a stale term, and commitIndex must never regress:
    // concurrent proposals can settle out of index order.
    const majority = Math.floor((this.peers.size + 1) / 2) + 1;
    if (
      this.node.state === 'leader' &&
      this.node.currentTerm === entry.term &&
      successCount + 1 >= majority &&
      entry.index > this.node.commitIndex
    ) {
      this.node.commitIndex = entry.index;
      this.emit('log.committed', { index: entry.index });
    }
  }

  /**
   * Send one new entry to a peer. A refusal because the peer's log does not
   * match at prevLogIndex is followed by a resend of every entry after the
   * last index both logs agree on (Raft's nextIndex back-off). The legacy
   * in-process path reads the peer's log directly; the transport path uses
   * the follower's §5.3 conflict hints. Without it, a peer added after the
   * first proposal — UnifiedSwarmCoordinator adds every agent it registers —
   * starts with an empty log, refuses every later entry and never catches
   * up, and enough such peers stop the cluster from committing.
   */
  private async replicateToPeer(peerId: string, entry: RaftLogEntry): Promise<boolean> {
    if (this.transport) {
      const prevLogIndex = entry.index - 1;
      const outcome = await this.sendTransportAppendEntries(
        peerId,
        [entry],
        prevLogIndex,
        this.entryTermAt(prevLogIndex),
      );
      if (outcome.status === 'success') return true;
      if (outcome.status !== 'rejected') return false;
      return this.catchUpTransportPeer(peerId, entry.index, outcome.reply);
    }
    if (await this.appendEntries(peerId, [entry])) return true;

    const peer = this.peers.get(peerId);
    if (!peer || this.node.currentTerm < peer.currentTerm) return false;

    let matchIndex = 0;
    for (const e of this.node.log) {
      if (e.index >= entry.index) break;
      const theirs = peer.log.find(x => x.index === e.index);
      if (!theirs || theirs.term !== e.term) break;
      matchIndex = e.index;
    }
    const missing = this.node.log.filter(e => e.index > matchIndex && e.index <= entry.index);
    if (missing.length === 0) return false;
    return this.appendEntries(peerId, missing);
  }

  // Dream Cycle 2026-08-24 (swarm): per-voter weight for weighted consensus.
  // Clamped to [0,1] — a vote can never count for *more* than one unweighted
  // vote, so the raft safety margin (quorum computed from totalVoters) can
  // only get harder to satisfy under weighting, never easier/bypassable via
  // an oversized weight. Missing weights/voter defaults to 1 (flat vote),
  // reproducing today's behavior exactly when no weights map is supplied.
  private voteWeight(proposal: ConsensusProposal, voterId: string): number {
    const w = proposal.weights?.get(voterId) ?? 1;
    return Math.max(0, Math.min(1, w));
  }

  private async checkConsensus(proposalId: string): Promise<void> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal || proposal.status !== 'pending') {
      return;
    }

    const totalVoters = this.peers.size + 1;
    const castVotes = Array.from(proposal.votes.values());
    const approvingWeight = castVotes
      .filter(v => v.approve)
      .reduce((sum, v) => sum + this.voteWeight(proposal, v.voterId), 0);
    const totalCastWeight = castVotes.reduce(
      (sum, v) => sum + this.voteWeight(proposal, v.voterId),
      0
    );

    // #4458: quorum is never below a strict majority of approvals. The old
    // floor(n * 0.66) gave 1 for n = 2 and n = 3, so the leader's own
    // self-vote accepted a proposal even after a peer explicitly rejected it.
    // A configured threshold can still make quorum stricter, never looser.
    const threshold = this.config.threshold ?? 0.66;
    const strictMajority = Math.floor(totalVoters / 2) + 1;
    const quorum = Math.max(strictMajority, Math.floor(totalVoters * threshold));

    if (approvingWeight >= quorum) {
      proposal.status = 'accepted';
      this.emit('consensus.achieved', { proposalId, approved: true });
    } else if (totalCastWeight - approvingWeight > totalVoters - quorum) {
      proposal.status = 'rejected';
      this.emit('consensus.achieved', { proposalId, approved: false });
    }
  }

  private createResult(proposal: ConsensusProposal, durationMs: number): ConsensusResult {
    const totalVoters = this.peers.size + 1;
    const castVotes = Array.from(proposal.votes.values());
    const approvingWeight = castVotes
      .filter(v => v.approve)
      .reduce((sum, v) => sum + this.voteWeight(proposal, v.voterId), 0);
    const totalCastWeight = castVotes.reduce(
      (sum, v) => sum + this.voteWeight(proposal, v.voterId),
      0
    );

    return {
      proposalId: proposal.id,
      approved: proposal.status === 'accepted',
      approvalRate: totalCastWeight > 0 ? approvingWeight / totalCastWeight : 0,
      participationRate: proposal.votes.size / totalVoters,
      finalValue: proposal.value,
      rounds: 1,
      durationMs,
    };
  }

  // Handle vote request from another candidate
  handleVoteRequest(
    candidateId: string,
    term: number,
    lastLogIndex: number,
    lastLogTerm: number
  ): boolean {
    if (term < this.node.currentTerm) {
      return false;
    }

    if (term > this.node.currentTerm) {
      this.becomeFollower(term);
    }

    if (this.node.votedFor === undefined || this.node.votedFor === candidateId) {
      // Check log is at least as up-to-date
      const lastEntry = this.node.log[this.node.log.length - 1];
      const myLastTerm = lastEntry?.term ?? 0;
      const myLastIndex = lastEntry?.index ?? 0;

      if (lastLogTerm > myLastTerm ||
          (lastLogTerm === myLastTerm && lastLogIndex >= myLastIndex)) {
        this.node.votedFor = candidateId;
        this.resetElectionTimeout();
        return true;
      }
    }

    return false;
  }

  // Handle append entries from leader
  handleAppendEntries(
    leaderId: string,
    term: number,
    entries: RaftLogEntry[],
    leaderCommit: number
  ): boolean {
    if (term < this.node.currentTerm) {
      return false;
    }

    this.becomeFollower(term, leaderId);
    this.node.votedFor ??= leaderId;

    // Append entries
    this.node.log.push(...entries);

    // Update commit index
    if (leaderCommit > this.node.commitIndex) {
      this.node.commitIndex = Math.min(
        leaderCommit,
        this.node.log.length
      );
    }

    return true;
  }
}

export function createRaftConsensus(nodeId: string, config?: RaftConfig): RaftConsensus {
  return new RaftConsensus(nodeId, config);
}
