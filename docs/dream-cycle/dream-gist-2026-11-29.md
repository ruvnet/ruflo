# Swarm Consensus SOTA Report — 2026-11-29

TL;DR: Ruflo's `ByzantineConsensus.handlePrePrepare()` (`v3/@claude-flow/swarm/src/consensus/byzantine.ts`, was lines 325-329) checked the message's view number but never checked that `senderId` is the node's tracked primary — a leader-impersonation acceptance path that classical PBFT (1999) explicitly forbids. Fixed tonight with a small additive `isPrimaryId()` guard that reads the class's existing `addNode()`/`electPrimary()` bookkeeping. Three related gaps in the same consensus package (a digest-integrity check in the same handler, gossip vote-identity spoofing, and Raft's legacy log-contiguity gap) are disclosed, not fixed, to keep the patch to one conceptual change.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| Leader-based BFT is structurally vulnerable to targeted leader/primary attacks in LLM-agent swarms (3 convergent 2025 papers) | arXiv 2507.14928, 2505.05103, 2511.10400 | B |
| PBFT mandates per-message sender==primary verification for pre-prepare | Castro & Liskov, OSDI 1999 | A |
| Raft AppendEntries must reject non-contiguous entries via prevLogIndex/prevLogTerm | Ongaro & Ousterhout, USENIX ATC 2014 | A |
| etcd/raft pushes peer authentication to transport (mTLS+member IDs), not per-RPC signatures | etcd-io/raft source; HashiCorp Vault Raft+mTLS docs | B |
| No reproducible hierarchical-vs-mesh topology winner across tasks/models yet | arXiv 2602.20229 (single study); Chalmers 2026 thesis | C |

## Ruflo Current Capability

`v3/@claude-flow/swarm/src/consensus/{raft,byzantine,gossip}.ts`, dispatched via `consensus/index.ts`'s `ConsensusEngine`, wired into `UnifiedSwarmCoordinator`. `byzantine.ts`'s `handlePrePrepare` validates `viewNumber` only; `senderId` and the request digest are both unchecked before the node proceeds into `prepare`/`commit`. `raft.ts`'s legacy (no-transport) `appendEntries` path — the actual default, since `ConsensusEngine.initialize()` never passes a transport — pushes entries on a bare term comparison, no prevLogIndex/prevLogTerm check. `gossip.ts`'s vote map is keyed by an attacker-controlled `voterId` field from the payload rather than the transport-authenticated sender, unlike `byzantine.ts`'s own `handleInboundMessage`, which correctly overwrites claimed identity with `msg.from`.

## Competitor Comparison

| System | Sender==primary check? | Grade |
|---|---|---|
| LangGraph | No — single-orchestrator design, no primary/view concept; unshipped Ed25519-provenance RFC exists | C |
| AutoGen/AG2 | No — "conversational trust," content-schema validation only, no identity check | C |
| CrewAI | No — hierarchical manager-assigns model, no cryptographic peer-identity verification | C |
| OpenAI Agents SDK | No — handoff is an LLM-invoked tool call; guardrails validate content, not provenance | C |
| etcd/raft | N/A by design — delegates auth to transport (mTLS+member IDs), not per-RPC | B |
| Classical/modern PBFT (BFT-SMaRt, CometBFT) | **Yes — spec-mandated** | A/B |
| Academic Byzantine-robust LLM-swarm research | Active 2025-26 niche, no production library yet | B |

**Why the "None" rows aren't the whole story**: the four LLM frameworks score None by architecture, not oversight — centralized/cooperative designs have no primary-impersonation attack surface to defend. Among systems that *do* implement real consensus, the split is sharper: etcd/raft deliberately defers to transport-layer auth (a legitimate design choice), while classical PBFT treats sender-is-primary verification as a 25-year-old spec requirement. Ruflo's gap is therefore a genuine regression against established BFT theory, not an unsolved industry problem.

## Hypothesis

Given a ByzantineConsensus node, when `handlePrePrepare()` is extended to verify an incoming pre-prepare's `senderId` is the node's tracked primary (rejecting it otherwise), then a forged pre-prepare from a non-primary, unknown, or self-forged sender should be dropped before entering the prepare/commit pipeline, relative to the current baseline which accepts it unconditionally, subject to: zero false-positive rejections of legitimate primary→replica pre-prepares across ≥2 test scenarios, all existing `ByzantineConsensus` tests stay green, and the fix is purely additive with no wire-format change.

## Benchmarks

6 new tests in `v3/@claude-flow/swarm/__tests__/byzantine-preprepare-primary-check.test.ts` (4 discriminating: known-non-primary sender, self-forged sender, unknown sender id, demote/promote via re-`addNode`; 2 controls: pre-existing stale-view guard, legitimate-primary acceptance). Two pre-existing test files forward-fixed (sender identity only, assertions unchanged — see issue #5189 §9).

## Evaluation

**evaluated: accepted.** Stash-isolated baseline (`byzantine.ts` reverted, tests kept): exactly the 4 discriminating tests fail, 391/395 pass. Candidate: 395/395, 0 regressions. `tsc --noEmit`: 275 pre-existing errors byte-identical both ways (missing `@types/node`/lib config, unrelated), 0 new. Independently reproduced from scratch by a fresh-context adversarial critic via its own stash/pop — same 391/4 split on baseline, same 395/395 on candidate, same 275/275 tsc count. Critic verdict: **CONFIRMED-WITH-CAVEATS**, no blocking issues.

**Disclosed reachability correction**: `ConsensusEngine.initialize()` defaults to `'raft'`, not `'byzantine'`, and even when `'byzantine'` is explicitly selected, `createByzantineConsensus()` never wires a `ConsensusTransport` — so `handlePrePrepare` has no inbound-message driver on the currently-exercised default production path. This fix closes a real gap in the class's own contract and matters for any ADR-095 G2 transport-wired BFT deployment (the exact scenario PBFT exists for), but changes no behavior on the default raft/mesh path today — disclosed, not oversold, matching house convention (cf. 2026-11-25's AttentionCoordinator reachability note).

## Darwin Results

Skipped — binary accept/reject guard, no tunable parameter, consistent with precedent on every binary-correctness fix since 2026-11-14.

## SOTA Proof & Witness

- Session commit: `2d4180f662b44ccd9617fa7756e97e52afcc82bb`
- Candidate commit: `a919186` on `dream/2026-11-29-swarm`
- Report SHA256 (computed over this file's content as it stood immediately before this Witness section's final rewrite — this section's own bytes are necessarily excluded from the hash it reports): `d8332c0dc5c49c719312216a43d3a1ad81c11183cfa8c466c5ae9636b494f695`
- Witness stamp (`sha256(report_sha256 + session_commit)`): `5f70732459a3e83a5701d9e75621af51400466afc4c332b1f9fddc2158bfb31c`
- Evaluation receipt: `@claude-flow/swarm` vitest 4.1.9, 395/395 (389 pre-existing + 6 new), stash-isolated baseline 391/395 (4 predicted discriminating failures)
- Adversarial critique: independently reproduced from scratch, verdict CONFIRMED-WITH-CAVEATS (all caveats non-blocking — see issue #5189 §9, §12)
- Darwin lineage: none (skipped — binary guard, no tunable parameter)
- Flywheel evidence identity: no `.claude-flow/flywheel/` store exists in this repo yet; evidence recorded inline in this gist + issue #5189 (OBSERVATION: senderId unchecked pre-fix; MEASUREMENT: 4/4 discriminating failures baseline, 395/395 candidate; DECISION: ACCEPT)

## Recommended Next Steps

1. Fix `handlePrePrepare`'s companion digest/payload-integrity gap (same handler, same test harness, ~8-12 lines) on a near-future swarm night — scored 4.55 tonight, second-highest.
2. Fix `GossipConsensus`'s vote/identity spoofing (`voterId` never checked against authenticated `senderId`) — scored 4.65 tonight, novel, production-reachable via `selectOptimalAlgorithm()`'s gossip path for large-scale eventual-consistency swarms.
3. Pick up `RaftConsensus` legacy `appendEntries`'s missing log-contiguity check (scored 4.35, deferred 2026-11-10/11-25/tonight — 3rd disclosure, candidate for forced pickup on the next swarm night per STEP 1.1) — needs a ~40-60 line fix touching several call sites, larger/riskier than tonight's pick.
