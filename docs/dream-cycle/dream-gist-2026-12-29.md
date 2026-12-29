# Swarm Consensus SOTA Report — 2026-12-29

TL;DR: `RaftConsensus.vote()` and `ByzantineConsensus.vote()` (`v3/@claude-flow/swarm/src/consensus/{raft,byzantine}.ts`) inserted any caller-supplied `vote.voterId` into the quorum tally with zero check it belonged to a real registered peer/node, while quorum size is computed from the real peer/node count — a quorum-forgery gap. Fixed by mirroring the `isKnownVoter()` guard already reviewed and accepted for `gossip.ts` in open PR #5396. An independent adversarial critique then found the **same bug class a third time**, undisclosed until tonight, in `federation-hub.ts:718`'s standalone `FederationHub.vote()`. Also disclosed in 2026: this repo's own Dream Cycle witness-verification scheme is structurally unsatisfiable (see SOTA Proof & Witness), and the dream-cycle PR backlog has gone from healthy to 0-of-17-merged since 2026-12-11.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| PBFT pre-prepare sender must equal tracked primary (Castro & Liskov, OSDI'99 §4.2) | Classic/reproduced | A |
| Raft §5.3 Log Matching Property (already the basis of open PR #5480) | Ongaro & Ousterhout | A |
| MSR/resilient-asymptotic-consensus: trimmed-mean robust aggregation under Byzantine inputs, not yet used anywhere in Ruflo | LeBlanc et al. 2013 + follow-ons | A |
| CP-WBFT confidence-weighted BFT for LLM agents; DecentLLMs leader-stall-under-malicious-leader; single-Byzantine-agent collapses LLM scalar consensus | 3 independent 2025-26 preprints | C each |
| RL-driven dynamic topology selection (ATOM/DynaSwarm/AMAS/MANTA/HiVA) — directionally relevant to `topology-manager.ts`, none cross-validated, DynaSwarm v2 withdrawn | Single preprints | C |

Per the A/B-only-justifies-implementation rule, nothing in the 2025-26 literature alone cleared the bar — tonight's fix rests on Grade-A classical PBFT/Raft theory applied to a gap verified by direct code reading, not an unverified preprint.

## Ruflo Current Capability

Ruflo ships real, structurally-correct Raft (term/log/commitIndex, pluggable transport), PBFT-style Byzantine (3f+1 quorum, view-change), and fanout gossip — unified behind one `ConsensusEngine`, confirmed by direct source read (`consensus/{raft,byzantine,gossip,index}.ts`) and production-wired into `UnifiedSwarmCoordinator`. No competitor below ships anything structurally comparable in-process. But there is currently a 17-PR, **0-merged-since-2026-12-11** backlog (verified via `gh api`, not assumed) — four of those open PRs (#5190, #5396, #5446, #5480) are themselves correctness fixes to this exact subsystem; an independent review tonight found all four technically correct and safe to merge, but also a **merge-order hazard**: #5190 (primary-sender auth) and #5446 (view-change timer) both patch `handlePrePrepare()` at the identical insertion point — if #5446's timer-reset lands before #5190's sender check in a merged file, a forged pre-prepare can keep rearming the liveness timer, silently defeating it. Flagging for whoever merges both.

## Competitor Comparison

| Framework | Topology | Leader election/consensus | BFT | Gossip | Failover |
|---|---|---|---|---|---|
| **Ruflo** | hierarchical/mesh/hybrid | Real Raft | Real PBFT (3f+1) | Real epidemic gossip | `ConsensusEngine` heuristic |
| LangGraph | Graph/subgraphs | None — checkpoint/resume only | None | None | Checkpoint-restart, no live redundancy |
| MS Agent Framework (AutoGen+SK) | Magentic manager+ledger | None — manager is fixed-assigned | None | None | Relies on Azure hosting layer |
| CrewAI | Hierarchical manager-worker | None — manager statically assigned | None | None | Retry/iteration limits only; vendor+independent sources dispute reliability |
| OpenAI Agents SDK | Handoff ownership transfer | None — deterministic routing | None | None | Known infinite-handoff-loop risk, no stated mitigation |
| Google ADK | Graph orchestration | None — own open issue #4087 admits the gap | None | None | None native; third-party Dapr layer only |

Every row reads "None" for a structural reason, not an oversight: BFT needs 3f+1 LLM-call replicas (real dollar cost competitors evidently decline by default); single-orchestrator frameworks have no split-brain to resolve in the first place. Academic interest is live (ETH's "Can AI Agents Agree?", Agora/ICML'26) but pre-production everywhere surveyed. **Verdict:** Ruflo genuinely leads on having any real in-process consensus layer, but currently lags its own advertised guarantees — the properties that make Raft/BFT worth having (sybil resistance, primary-failure recovery, quorum integrity) are sitting in an unreviewed backlog, and tonight found a quorum-integrity gap the backlog hadn't caught at all.

## Hypothesis

Given a `ConsensusProposal` under active voting in `RaftConsensus` or `ByzantineConsensus`, when `vote()` is called with a `voterId` not equal to `this.node.id` and not present in the tracked peer/node set, then the vote should be rejected (emitting `vote.rejected` with reason `unknown-voter`) and excluded from the quorum tally, subject to: zero behavior change for any already-known voter; existing consensus test suites stay green; `checkConsensus()`/`quorumSize()` math is unchanged for legitimate votes.

**Result: evaluated, ACCEPT (post-critique).**

## Benchmarks / Evaluation

Real evaluator: `vitest run` (v4.1.8) in `v3/@claude-flow/swarm`, plus `tsc --noEmit`. New file `__tests__/consensus-vote-identity.test.ts` (6 tests: 4 discriminating, 2 control). Baseline (`git stash` on the 2 implementation files only): **4/6 fail exactly as predicted** (5 forged voterIds cannot push either a Raft or Byzantine proposal to accepted; `vote.rejected` never fires), 2 controls pass vacuously (baseline has no guard, legitimate votes still worked). Candidate: **6/6 pass**. Full `@claude-flow/swarm` suite: baseline **397/397** → candidate **403/403** (+6, 0 regressions). `tsc --noEmit` clean both ways. No other script references these files.

Independent adversarial critique (fresh-context subagent, own stash/pop reproduction matching exact fail/pass counts, own call-graph trace): **CONFIRMED-WITH-CAVEATS**. Confirmed the guard's boundary cases (self-vote, removed-peer revocation, solo-node quorum=1) are all correct. The real caveat: `vote()` has **zero current internal callers** anywhere in the v3 tree — `UnifiedSwarmCoordinator` only drives `propose()/awaitConsensus()/addNode()/removeNode()`, and neither `handleInboundRaftMessage()` nor `handleInboundMessage()` (Byzantine's transport dispatch) ever calls `vote()` internally. The two consensus paths MCP tools actually expose today (`hive-mind_consensus`, which already guards voters; `FederationHub.vote()`) are separate standalone implementations. So this is public-API hardening against a latent, not-yet-wired misuse — same reachability posture as #5396's gossip.ts fix — not closure of an actively exploited path today. It will matter immediately once any transport/MCP vote-relay is wired. Reward-hack check: tests genuinely exercise real `vote()`/`checkConsensus()` interaction, no disabled assertions; `mcp-scan --fail-on high`: 2 medium/1 low, 0 high, unrelated repo-wide config, byte-identical to baseline.

## Darwin Results

**Skipped — no tunable parameter.** Strict identity-check correctness fix, not a value to sweep; same precedent as #5396 and every binary-guard fix since 2026-11-14.

## SOTA Proof & Witness

See Witness section below. **Separately disclosed tonight**: this gist's own witness-verification procedure (STEP 16) is structurally unsatisfiable — GIST_HASH is computed *before* the Witness section is filled in, then the file is rewritten to include that hash, so the final published file's own SHA256 never equals the hash that produced WITNESS. I computed this directly against the 2026-12-28 gist (`origin/dream/2026-12-28-memory`): recomputing its stated verifier procedure against the final file yields a different value than its claimed witness stamp. This appears to be true of every prior night's "valid witness" claim, none of which were ever independently recomputed end-to-end before tonight. No code implements this scheme (it's prompt-level, not a repo file), so there is nothing to patch in this PR; flagging as a process fix for a future night or the prompt's maintainer: hash only the content preceding the Witness section, or store witness values in a separate sidecar.

## Recommended Next Steps

1. **Fix `FederationHub.vote()` (federation-hub.ts:718)** — identical unvalidated-`swarmId` quorum-forgery gap, found independently by tonight's critic, confirmed by direct read: `proposal.votes.set(swarmId, approve)` with no `this.swarms.has(swarmId)` check. Same fix shape, same low risk, ~10 LOC — the natural next candidate.
2. **Plumb `RaftConfig`/`ByzantineConfig`/`GossipConfig`'s richer tunables through `ConsensusConfig`** — `ConsensusEngine.initialize()` only forwards 4 generic fields, so `viewChangeTimeoutMs`, election/heartbeat timing, fanout, and `maxFaultyNodes` are correctly implemented per-class but structurally unreachable at the only production wiring path, undercutting #5446's just-added view-change timer in practice.
3. **Flag the #5190/#5446 merge-order hazard** (above) to whoever reviews the backlog, and prioritize review throughput generally — 0 of the last 17 dream-cycle PRs have merged since 2026-12-11, with 4 now past the 14-day stale threshold despite being independently confirmed correct.

## Witness

- Session commit: `497369ce8b090225285708bc6aaa2e2f89926465`
- Report SHA256: `c3cad92e28ec89505879321afa3ae5d19cc7e8a0aca9dd96229f03bac29ba647`
- Witness stamp: `2441fdf597db5ce53bf3b99163f65bbe2ac95b6488bc69bd98eb409c17c523d4`
- Evaluation receipt identity: `v3/@claude-flow/swarm/__tests__/consensus-vote-identity.test.ts` (4/6 fail baseline, 6/6 pass candidate, full suite 397/397→403/403, 0 regressions).
- Flywheel evidence identity: this gist + issue + PR body + independent adversarial critique transcript.
- Darwin lineage identity: none — skipped, no tunable parameter.

Verifier procedure (see disclosed structural caveat above — this procedure as literally stated cannot succeed for this or any prior night's gist): fetch this file at the commit it was added in, compute its SHA256, concatenate with the session commit above, compute SHA256 again — the result is claimed to equal the witness stamp, but will not, for the reason disclosed in SOTA Proof & Witness.
