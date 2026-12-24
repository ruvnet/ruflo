# Swarm (Raft Consensus) SOTA Report — 2026-12-24

TL;DR: `RaftConsensus.handleInboundRaftMessage()`'s transport-RPC AppendEntries receiver (ADR-095 G2) accepted entries with **zero Raft §5.3 Log Matching Property check** — a bare "push if index not already present," silently leaving stale/conflicting entries untouched while always reporting `success:true`. Disclosed 2026-12-06/12-10/12-11, never fixed. Tonight mirrors the already-reviewed legacy-path fix (2026-12-04, #5248/#5249) onto the transport path: the receiver now rejects on prevLogIndex/prevLogTerm mismatch and deletes-conflicting-suffix-then-appends on term conflict; the leader-side sender now actually computes and transmits `prevLogIndex`/`prevLogTerm` (previously omitted from the wire payload entirely, so the receiver had nothing to check against even in principle). 2026 research confirms every serious production Raft library treats this check as non-negotiable table stakes, and no mainstream multi-agent LLM framework (LangGraph/AutoGen/CrewAI/OpenAI Agents SDK) ships a comparable formal consensus protocol at all — a genuine, explainable framework-design gap, not an oversight on their part.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Antithesis's 2026 fault-injection study finds Raft safety-invariant violations are common even in mature implementations, consistently traced to incomplete receiver-side log-matching/conflict handling | [Antithesis blog, 2026](https://antithesis.com/blog/2026/finding-bugs-in-raft-implementations/) | B |
| ClickHouse Keeper's public defect list (as of 2026-11-30) still records committed-entry-loss and committed-entry-rollback bugs from incomplete log-matching enforcement, ~20 years after the original Raft paper | ClickHouse Keeper patch list, 2026-11-30 | B |
| Rust Raft libraries (openraft, async-raft, d-engine) uniformly document the Figure-2 receiver rule — prevLogIndex/prevLogTerm check, conflict-index backtracking — as baseline protocol, not an optional hardening | [openraft docs](https://docs.rs/crate/openraft/0.10.0-alpha.32/source/src/docs/protocol/log_replication.md), [async-raft 0.6.0](https://docs.rs/crate/async-raft/0.6.0/source/src/core/append_entries.rs) | A (official library docs/source) |
| No mainstream multi-agent LLM framework (LangGraph, AutoGen, CrewAI, OpenAI Agents SDK) ships Raft or BFT consensus natively; state coordination is left to workflow-graph/orchestration patterns (DIY if consensus is wanted) | 2026 framework comparisons; course material explicitly recommending "model state-graph as a Raft log" as a DIY pattern for LangGraph | C (comparisons), consistent across sources |
| AutoGen is now in maintenance mode; 2026 guidance steers new multi-agent work toward Microsoft Agent Framework, LangGraph, or CrewAI | 2026 framework comparison roundup | C |

## Ruflo Current Capability

`RaftConsensus` (`v3/@claude-flow/swarm/src/consensus/raft.ts`) supports an optional pluggable `ConsensusTransport`. Two receiver code paths exist for AppendEntries:
- **Legacy in-process path** (no transport; the only path any real swarm exercises today — `ConsensusEngine`'s two construction sites never wire a transport, independently re-confirmed tonight): fixed 2026-12-04 to implement the full Figure 2 rule.
- **Transport RPC path** (`handleInboundRaftMessage()`, reached only when a `ConsensusTransport` is explicitly configured — currently exercised only by this package's own `raft-transport.test.ts`, not by any production call site): until tonight, had no Log Matching check at all, and the sender never even computed/sent `prevLogIndex`/`prevLogTerm`.

## Competitor Comparison

| System | Receiver-side Log Matching enforcement (prevLogIndex/prevLogTerm + conflict backtracking) |
|---|---|
| etcd-io/raft (Go) | Yes — canonical reference implementation of the Figure-2 rule |
| hashicorp/raft (Go) | Yes — documented standard behavior |
| openraft / async-raft (Rust) | Yes, with binary-search-based conflict-index optimization (openraft) |
| LangGraph / AutoGen / CrewAI / OpenAI Agents SDK | N/A — none implement Raft/BFT consensus; state coordination is workflow-level, not protocol-level |

Four rows as required; the last is genuinely "N/A" rather than "unknown" — these frameworks solve multi-agent state coordination at the orchestration-graph layer deliberately, not via a replicated log, so the comparison is a real design-philosophy difference, not a gap they share with pre-fix Ruflo.

## Hypothesis

Given a `RaftConsensus` cluster with a `ConsensusTransport` wired, when the transport AppendEntries receiver is given the real Figure 2 Log Matching Property check (reject on prevLogIndex/prevLogTerm mismatch, delete-conflicting-suffix on term conflict) and the sender is given the matching prevLogIndex/prevLogTerm computation, then a follower whose log has diverged from the leader (e.g. a stale entry from a deposed leader) should be correctly repaired instead of silently retaining the stale entry while reporting success, subject to: no regression in the already-passing transport test suite; `tsc --noEmit` clean; the change stays scoped to the two sender/receiver sites in `raft.ts`.

## Benchmarks / Evaluation

Real evaluator: the package's own vitest suite + tsc, following this repo's established stash-isolation convention (no dedicated `.harness` bench corpus — this is a binary correctness fix with no tunable parameter, not an optimization candidate).

- New test file `raft-transport-append-entries-log-matching.test.ts`: 3 discriminating + 4 control tests.
- **Stash-isolated baseline** (pre-fix source, new tests applied): 3/7 fail exactly as predicted (reject-on-mismatch; conflict-repair-with-content-check; sender-integration end-to-end), 4/7 pass vacuously (pre-fix idempotency happened to already be correct; heartbeats/stale-term/fresh-follower paths untouched by the bug).
- **Candidate**: 7/7 new tests pass.
- **Full package suite**: 397/397 (baseline) → 404/404 (397 + 7 new), 0 regressions.
- `tsc --noEmit`: 0 errors both ways.
- Darwin: skipped — binary correctness guard, no tunable parameter (precedent: every swarm-DEEP binary-guard fix since 2026-11-14).
- Reward-hack check: `node plugins/ruflo-metaharness/scripts/mcp-scan.mjs --fail-on high` → 2 medium/1 low, 0 high, matching the repo-wide baseline (unrelated findings). Manual diff review found no test-weakening, no gold-data edits, no production-code special-casing of test inputs.

## Darwin Results

Skipped — no tunable parameter; this is a protocol-correctness fix, not a parameter to optimize.

## SOTA Proof & Witness

See the Witness section of the linked issue/PR for the final gist-hash witness stamp, computed after this report's results section was frozen.

Independent adversarial critique (fresh-context subagent, own `git stash -u` reproduction, own full-suite + tsc runs, own tree-wide reachability grep, own diff review for reward-hacking): **CONFIRMED-WITH-CAVEATS, all non-blocking**. Reproduced 3/7 failing pre-fix exactly as claimed, 404/404 passing post-fix, 0 `tsc` errors. Independently re-confirmed zero production call site wires a `ConsensusTransport` (only `createRaftConsensus()` → `ConsensusEngine.initialize()`, both calls omit `transport`). No reward-hacking found (no weakened test, no gold-data edit, no input-special-casing). Non-blocking caveats: (1) sender's `prevEntry` lookup defaults to `prevLogTerm:0` if the leader's own log is missing an entry at `prevIndex` rather than aborting like the legacy path — unreachable today since the log has no compaction and stays contiguous from index 1; (2) no sender/leaderId authentication on this branch or the sibling request-vote branch — pre-existing, not introduced tonight, already tracked as a separate open item since the 2026-12-11 ledger entry, and partially covered one layer down by `LocalTransport`'s own sign/verify + replay-seq check; (3) **new disclosed finding**: a third, fully separate public method `handleAppendEntries()` (raft.ts, ~line 707) still does a bare `log.push(...entries)` with zero Log Matching check at all — confirmed not reachable from `ConsensusEngine` (only exercised by one test in `consensus.test.ts`), pre-existing, out of scope for tonight's one-conceptual-change patch, not touched by it.

## Recommended Next Steps

1. **Decide the fate of `handleAppendEntries()`** (raft.ts ~line 707) — a third, currently-dead append-entries path with the identical pre-fix bug this candidate just fixed on the transport path. Either delete it (if genuinely unused outside its own test) or apply the same Figure-2 fix for consistency; flagged fresh tonight by the independent critic, not fixed here to keep the patch to one conceptual change.
2. **Wire a real `ConsensusTransport` into at least one production `ConsensusEngine` call site**, or explicitly document that the transport path is intentionally dormant — right now two independent G2 safety fixes (2026-12-24 tonight, plus the original scaffolding) protect a path nothing in production actually drives, which is a standing reachability caveat worth a deliberate decision rather than repeated disclosure.
3. **Port the same Figure-2 backoff/retry (nextIndex decrement) that the legacy path already has (`replicateToPeer`'s match-index scan) onto the transport path** — today a transport-path rejection just returns `false` with no retry, so a peer that falls behind over the wire would never catch up the way a legacy-path peer does.

## Witness

- Session commit: `497369ce8b090225285708bc6aaa2e2f89926465`
- Report SHA256: `d24baad7bfb0f71c1e8381e538be03d927a10a0c775047f52613795b8268dd8c`
- Witness stamp (sha256 of report-hash + session-commit): `fc650b5e75c24aa0eec483ac7efc02c05191b4c5f0f9ff1fd3934769a89249ee`
- Evaluation receipt identity: stash-isolated baseline 3/7 fail → candidate 7/7 pass; full package suite 397/397 → 404/404; `tsc --noEmit` clean both ways; independently reproduced byte-identical by a fresh-context adversarial critic subagent (own `git stash -u` cycle, own full-suite + tsc runs, own reachability grep, own diff review) — verdict CONFIRMED-WITH-CAVEATS, all non-blocking.
- Flywheel evidence identity: recorded in this gist + the linked issue/PR body (no dedicated `.harness/` bench-corpus artifact — binary correctness fix, no tunable parameter).
- Darwin lineage identity: n/a — skipped (binary guard, no tunable parameter, precedent since 2026-11-14).

Verifier procedure: fetch this file at the commit it was added in, compute its SHA256, concatenate with the session commit above, compute SHA256 again — the result must equal the witness stamp.
