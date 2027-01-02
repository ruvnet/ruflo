# Swarm Consensus SOTA Report — 2026-12-04

TL;DR (2026-12-04): Ruflo's production-reachable Raft `appendEntries()`
path silently corrupted follower logs (no Log Matching Property check).
Fixed with a 6-test, ~45-line patch; 395/395 swarm suite passes, 0
regressions, independently reproduced by an adversarial critic.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Antithesis fault-injection testing found real log-matching-class bugs in every production Raft it tried (HashiCorp Raft, Aeron Cluster, OpenRaft, MicroRaft) | antithesis.com/blog, 2026 | B |
| Microsoft's CCF formally-verified trace analysis found a leader committing without quorum confirmation and a follower rolling back committed entries — same failure family as Ruflo's gap | arXiv:2406.17455 | A |
| Mainstream agent frameworks (LangGraph, AutoGen/Agent Framework, CrewAI, OpenAI Agents SDK) structurally avoid this failure class by design: single-orchestrator state ownership, not peer replication | official docs/release notes, cross-checked practitioner writeups, 2025-2026 | B |
| Raft Log Matching Property (Ongaro & Ousterhout, USENIX ATC 2014, §5.3/Fig. 2) is the standards-level spec Ruflo's legacy path omitted entirely | original paper; etcd/openraft source directly implement it | A |

## Ruflo Current Capability

`v3/@claude-flow/swarm/src/consensus/raft.ts` implements Raft for
hive-mind/swarm coordination — a real architectural differentiator vs.
competitors, since none of them attempt peer-to-peer consensus at all.
`RaftConsensus.appendEntries()` has two code paths: a transport-wired RPC
path (ADR-095 G2, confirmed dead — `ConsensusEngine`'s two
`createRaftConsensus()` call sites, `consensus/index.ts:80,108`, never
pass a `transport`), and a "legacy in-process" path that is the *only*
one any real swarm exercises. That path did:

```js
if (this.node.currentTerm >= peer.currentTerm) {
  peer.currentTerm = this.node.currentTerm;
  peer.state = 'follower';
  peer.log.push(...entries);   // <-- no consistency check at all
  return true;
}
```

No prevLogIndex/prevLogTerm check, no conflict detection/truncation, no
idempotency guard. A peer with a stale entry from an old term got new
entries pushed on top, producing duplicate/conflicting log indices — a
real Log Matching / Leader Completeness violation, not a test-mode
shortcut. Disclosed 2026-11-10 (alongside a sibling `requestVote()` fix in
the same file), confirmed unchanged 2026-11-25, picked up tonight on
swarm's rotation.

## Competitor Comparison

| Framework | Consensus/coordination correctness capability | Confidence |
|---|---|---|
| LangGraph | No consensus; checkpointer-based state snapshotting. Third-party 2026 writeups note it solves data consistency, not action consistency (double-fire risk) | C |
| AutoGen → Microsoft Agent Framework (GA Apr 2026) | No consensus; production guides use Redis optimistic locking, not replicated-log agreement | B |
| CrewAI | No consensus or locking found; one vendor add-on bolts on propose-validate-commit externally | C |
| OpenAI Agents SDK (successor to Swarm) | No consensus; single-orchestrator handoff model by design | B |
| etcd/raft, HashiCorp Raft, openraft, TiKV raft-rs | All enforce Log Matching as a hard invariant — the real standard Ruflo's broken path skipped | A |

None of the four agent frameworks need Raft because they centralize state
in one orchestrator — a structural choice, not an oversight. Ruflo is the
one vendor here actually claiming peer-replicated consensus, which makes
shipping it broken worse reputationally than competitors' ordinary
race-condition bugs, precisely because it's the harder claim.

## Hypothesis

Given a Ruflo swarm/hive-mind cluster using `RaftConsensus`'s
production-reachable legacy AppendEntries path, when the Log Matching
Property check (prevLogIndex/prevLogTerm consistency + conflict
truncation) is added to the legacy branch, then a peer whose log has
diverged from the leader should have that divergence detected and
resolved instead of silently corrupted, subject to: no regression on the
389 pre-existing swarm tests, no change to the (dead) transport path, and
no change to non-conflicting replication's majority-counting behavior.

## Benchmarks / Evaluation

Repo convention for this bug class (established across ~10 prior
dream-cycle swarm/consensus nights) is stash-isolated baseline-vs-candidate
test comparison, not a JSON benchmark corpus — correctness bugs here are
evaluated by the real test suite, not a synthetic benchmark.

- New file `raft-legacy-append-entries-log-matching.test.ts`: 6 tests (3
  discriminating: conflict-truncation, missing-prevLog rejection,
  duplicate-append idempotency; 3 controls: fresh in-order append,
  heartbeat no-op, end-to-end `propose()`).
- Baseline (`git stash` the fix): 3/6 fail exactly as predicted.
- Candidate: 6/6 pass.
- Full `@claude-flow/swarm` suite: 395/395 (389 pre-existing + 6 new), 0
  regressions.
- `tsc --noEmit`: 0 errors, clean both ways.
- Reward-hack check: manual (repo's own `metaharness mcp-scan` needs the
  CLI package built from source, not available this session — same gap
  disclosed 2026-11-28). No test weakening, no gold-data changes, no
  selective task removal — this patch only touches the one method and
  adds one test file.

## Darwin Results

Skipped — binary correctness guard, no tunable parameter (precedent:
every swarm-consensus correctness fix since 2026-11-14 skipped Darwin for
the same reason).

## SOTA Proof & Witness

Independently reproduced by a fresh-context adversarial critic: own
stash/pop cycle (3/6 fail baseline → 6/6 pass candidate, matching exactly),
own full-suite run (395/395), own `tsc --noEmit` run (clean), own
production-reachability grep. Verdict: **CONFIRMED-WITH-CAVEATS**
(non-blocking) — (1) the heartbeat early-return skips the log-matching
check by design, safe today only because `sendHeartbeats()` discards the
return value (now documented in-source); (2) two related paths remain
deliberately unfixed (the public `handleAppendEntries()` twin, blocked by
its own signature; the transport-wired `handleInboundRaftMessage()`'s own
simplified dedup, unreachable from production); (3) the Raft citation was
independently checked as accurate, not overclaimed.

Session commit (parent): `c61201eb94c4c47dae03239f0f6da2de43cba23d`
Candidate commit: `c6852a6`
Issue: #5248 · PR: see issue for link once opened
Witness stamp: computed over this file and published in the PR description
(see PR §13, "Witness") per the repo's standard witness procedure.

## Recommended Next Steps

1. Human review + merge of `dream/2026-12-04-swarm`'s Raft log-matching
   fix.
2. Follow-up (not fixed tonight, scope-blocked): the public, test-only
   `handleAppendEntries()` method has the identical unguarded
   `this.node.log.push(...entries)` bug, but its method signature has no
   `prevLogIndex`/`prevLogTerm` parameters to check against — a real fix
   needs a breaking signature change (MAJOR-version territory), not a
   same-night patch.
3. Harden the 3 `@ruvector/*` optional dependencies that 404 on the npm
   registry (`sparse-inference-wasm`, `micro-hnsw-wasm`,
   `hyperbolic-hnsw-wasm`, `cognitum-gate-kernel` — never published, not
   merely uninstalled) across `quantum-optimizer`/`ruvector-upstream`/
   `hyperbolic-reasoning` plugin manifests — degrades gracefully today via
   `.catch(() => null)`, but the declarations structurally can never
   succeed and should either point at real packages or be removed.
