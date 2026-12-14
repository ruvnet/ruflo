# Swarm Consensus SOTA Report — 2026-12-14

TL;DR: Ruflo's `GossipConsensus` (`v3/@claude-flow/swarm/src/consensus/gossip.ts`)
accepted any `vote.voterId` string with zero check it belonged to a known
node — a caller (local, or a 'vote' message arriving over a wired
`ConsensusTransport`) could fabricate unlimited distinct identities and
inflate a proposal's vote count past `convergenceThreshold`, since
`checkConvergence()` only ever computes `votes.size / totalNodes`. Fixed
in both the local (`vote()`) and gossip-relay (`handleVoteMessage()`)
acceptance paths. **Corrected after independent adversarial critique**: an
initial reachability claim ("fires through Gossip's own no-transport
legacy path in a real swarm today") overstated it — the critic found
**zero production callers of `.vote()` on any `ConsensusEngine` instance
anywhere in `v3/`** (not just no transport wiring; nothing calls it at
all). This is defense-in-depth hardening of exported public API surface
(`GossipConsensus`/`ConsensusEngine`/`IConsensusEngine` are all exported),
not an actively-exploited path in a running swarm today — corrected here
rather than left standing. The identical unguarded pattern (critic-found,
not disclosed in the original draft) exists unfixed in `byzantine.ts:264`
and `raft.ts:239`, same verbatim fix shape, not fixed tonight to keep this
diff to one file/one conceptual change.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| No mainstream multi-agent framework (LangGraph, AutoGen/AG2, CrewAI, OpenAI Swarm/Agents SDK) implements Raft/PBFT-style quorum consensus between agents at all — they coordinate via shared-state reducers or handoffs, so none has an analogous sender-identity surface | LangGraph arXiv 2608.25099; AG2 docs; OpenAI Swarm README | A/B |
| Sender/identity authentication between LLM agents is an actively-debated, unsolved 2025–2026 gap, not solved-but-unpublished — proposed fixes (mTLS/SPIFFE-style workload identity, DIDs+verifiable credentials) are research proposals, not shipped by any framework | A2A/AP2/ERC-8004 trust eval, arXiv 2511.03434; BlockA2A, arXiv 2508.01332; CSA "Securing the Swarm" (Jun 2026) | B |
| "Self-Anchored Consensus" (EMNLP 2026) proposes receiver-side confidence scoring so a Byzantine agent can't inflate its own score — closest 2026 paper to Ruflo's gap, different protocol family (no Raft/PBFT wire framing) | arXiv 2605.09076 | B |
| Prompted LLM agents often fail to converge under Byzantine framing even where classical theory guarantees an algorithm exists — a caution for any weighted-vote layer | arXiv 2606.15024 | B |
| No Grade-A source quantifying real-world attack/failure rates from skipped sender-auth in agent orchestration specifically — explicitly searched, not found | — | n/a (negative result, disclosed) |

## Ruflo Current Capability

Three consensus implementations in `v3/@claude-flow/swarm/src/consensus/`:
Raft, Byzantine (PBFT-style), Gossip. 2026-12-04 fixed Raft's leader-side
`appendEntries()` (the no-transport legacy path, which **is**
production-live via `ConsensusEngine.addNode()`→replication) to enforce
the Figure-2 Log Matching Property. Still open: Raft's follower-side
`handleInboundRaftMessage()` (`raft.ts:129-148`) has the identical gap,
gated behind a `ConsensusTransport` nothing in `v3/` currently wires.
Byzantine's `handlePrepare()` sybil-quorum gap additionally overlaps an
in-flight, unmerged, now-stale PR (#5190, open 15 days, 1 comment, targets
the sibling `handlePrePrepare()` method in the same file). Gossip's own
`vote()`/`handleVoteMessage()` — confirmed by independent critique — have
**no current production caller at all** (not just no transport): nothing
in `UnifiedCoordinator` or anywhere else in `v3/` ever calls `.vote()` on a
`ConsensusEngine`. Byzantine's `vote()` (`byzantine.ts:264`) and Raft's
`vote()` (`raft.ts:239`) share this exact same unguarded-identity shape and
the exact same "no production caller" status — all three are hardening of
exported public API surface pending a real caller, not three bugs of
different severity. Fixing Gossip first tonight (not the others) was a
scoping choice to keep the diff to one file, not evidence Gossip was more
exploitable.

## Competitor Comparison

| Competitor | Formal multi-agent consensus? | Sender/identity auth? | Grade |
|---|---|---|---|
| LangGraph | None (shared-state reducers, trusted by construction) | None | B |
| AutoGen / AG2 | None (handoff-based; "Redundant" pattern is consensus-flavored, not quorum) | None | B |
| CrewAI | None found (hierarchical delegation) | None found | C (absence, not disproof) |
| OpenAI Swarm / Agents SDK | None — explicitly single-writer handoff by design | None | A (official README) |
| Ruflo (this repo) | Yes — Raft, Byzantine, Gossip all implemented | Partial — tonight closes Gossip's gap; Raft/Byzantine gaps latent, disclosed | — |

Why "None" across every competitor is real, not a research gap: none of
them attempt formal quorum consensus between agents at all, so there is no
analogous sender-authentication surface to compare against. Ruflo's
exposure here is a byproduct of being one of the few frameworks that
actually ships Raft/PBFT/Gossip between agents — closing it puts Ruflo
ahead of published practice, not behind it.

## Hypothesis

Given a `GossipConsensus` proposal under adversarial participation where a
caller can invoke `vote()` (locally, or via a gossiped 'vote' message over
a wired transport) with an arbitrary, unregistered `voterId`,

when `vote()` and `handleVoteMessage()` are changed to accept a vote only
when `voterId === this.node.id` or `voterId` is registered in `this.nodes`
(added via `addNode()`),

then the number of distinct forged-identity votes an external caller can
inject into a single proposal's quorum count should drop from unbounded
to exactly zero,

subject to: (1) quality — every existing legitimate vote path (self-vote,
registered-peer vote, weighted-consensus tests) must keep passing
unchanged; (2) safety — rejection must be observable (`vote.rejected`
event), not a silent no-op; (3) regression — 0 regressions in the full
`@claude-flow/swarm` suite, `tsc --noEmit` clean.

## Benchmarks / Evaluation

No tunable parameter (binary auth-guard), no `.harness/bench.json` corpus —
same evaluation shape as most recent swarm/security nightly fixes (11-14,
11-23–11-30, 12-01–12-06): a stash-isolated discriminating-test baseline
plus the package's real suite. New file `__tests__/gossip-vote-identity.test.ts`,
5 tests (2 discriminating, 3 control). Stash-isolated baseline: 2/5 fail
exactly on the 2 discriminating tests (forged local vote accepted;
forged remote-gossiped vote accepted), 3/5 control tests pass vacuously.
Candidate: 5/5 pass. Full `@claude-flow/swarm` suite: 402/402 (397
pre-existing + 5 new), 0 regressions. `tsc --noEmit`: 0 errors. Reward-hack
scan (`mcp-scan.mjs --fail-on high`): 2 medium/1 low, both pre-existing
repo-level findings unrelated to this diff, 0 high. Checked for other
scripts exercising `gossip.ts` (2026-12-06 ledger lesson): none found.
Independent adversarial critique: **CONFIRMED-WITH-CAVEATS**. Reproduced
the stash-isolated baseline and full-suite/tsc runs byte-identically; ran
a mutation test (stripped only the `vote()` guard, left `handleVoteMessage()`'s
intact) and confirmed exactly the local-path discriminating test fails
while the transport-path one still passes — proving the two tests cover
genuinely independent code paths, not one masking the other. Found and
corrected the reachability overclaim above, and found the undisclosed
same-pattern gap in `byzantine.ts`/`raft.ts` (now reflected here). No
blocking issues with the fix itself: clean event-emission (not forwarded
by `ConsensusEngine`, no info leak), O(1) guard (no DoS angle).

## Darwin Results

Skipped — binary identity-check guard, no tunable parameter, same
precedent as every swarm/security fix since 2026-11-14.

## SOTA Proof & Witness

Evaluated: **ACCEPT-scoped (post-critique)** — real, confirmed-genuine,
non-regressing fix; scope corrected from an initial reachability overclaim
to "defense-in-depth hardening of currently-uncalled public API surface,"
with a disclosed same-pattern follow-up in byzantine.ts/raft.ts.

Session commit: 4240115cb58eb08563b814c024b5c36609949c99
Branch: dream/2026-12-14-swarm
Evaluation receipt: stash-isolated test run (2/5 fail baseline, 5/5 candidate)
+ full `@claude-flow/swarm` suite 402/402 + independent adversarial critique
(reproduced byte-identical, ran its own mutation test, corrected 2 claims)
Flywheel evidence: no local `.claude-flow/flywheel/` store in this checkout
— evidence retained via this gist, the issue, and the PR instead
Darwin lineage: none (skipped — no tunable parameter)
Report SHA256: 8d6364c9ecc492673c7aaac37178c112c465aa5bbd1c1177a2cf1a539ead7a3f
Witness stamp: 2b6368393c092caaf28c6dfed8d1921a64c0c888e8c299b207d9b1917776ea60

Verifier procedure: fetch this gist's raw content, compute SHA256, concatenate
with the session commit above (hash + commit, no separator), compute SHA256
again; the result must equal the witness stamp above. As with prior nights,
this hash was computed on the file as it stood immediately before this
Witness section was filled in with its own final values.

## Recommended Next Steps

1. **Primary**: port tonight's exact `isKnownVoter`-shaped guard to
   `byzantine.ts:264`'s `vote()` (via its own `this.nodes` registry) and
   `raft.ts:239`'s `vote()` (via `this.peers`) — critic-confirmed identical
   unguarded-identity shape, same "no current production caller" status as
   Gossip's now-fixed gap. Scoped out of tonight's diff only to keep this
   patch to one file/one conceptual change, not because they're lower
   priority.
2. Close or supersede PR #5190 (Byzantine `handlePrePrepare`, open 15 days,
   1 comment, now STALE per this repo's own >14-day rule) — a human call,
   not something this session should force.
3. Tonight's fix does not authenticate the *sender* of a vote — only that
   the claimed `voterId` is a known identity. A registered node forging a
   *different* registered node's id remains possible. A future security-DEEP
   night should evaluate the cryptographic-identity proposals surveyed above
   (DIDs + verifiable credentials, or simpler HMAC-keyed peer tokens) against
   Ruflo's existing `ConsensusTransport` signing hook rather than reinventing
   one.
