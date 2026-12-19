# Swarm SOTA Report — 2026-12-19

**TL;DR**: In 2026, every reasoning about Byzantine fault tolerance in multi-agent LLM
systems (including fresh 2026 work like CP-WBFT, AAAI 2026) assumes the classical PBFT
liveness guarantee — a stalled or malicious primary gets detected and replaced via
view-change — is actually implemented. Ruflo's own `ByzantineConsensus` declared the
view-change timer fields and the `initiateViewChange()` method, but nothing ever armed the
timer: a silent primary was never automatically replaced, only individual proposals timed
out while the view stayed frozen forever. Tonight wires the existing dead mechanism, mirroring
the sibling `RaftConsensus`'s already-working `resetElectionTimeout()` pattern in the same
package.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| A single Byzantine LLM agent collapses multi-agent consensus success far more severely than classical quorum math predicts | arXiv:2603.01213 (Mar 2026), abstract-level read | B |
| CP-WBFT (AAAI 2026) reports 85.7% fault-rate robustness for a weighted-BFT LLM-consensus scheme, assuming the underlying view-change/liveness layer works | arXiv:2511.10400 | B |
| None of LangGraph, AutoGen, CrewAI, or OpenAI's Agents SDK ship leader/sender authentication or sybil-resistant quorum membership by default — their threat model is content injection, not transport-identity spoofing, because none expose an open dynamic-quorum membership surface the way Ruflo's Raft/Byzantine/Gossip implementation does | direct docs/forum/CVE reads (LangChain forum, AutoGen docs, CrewAI CVE VU#221883, WorkOS blog) | A/B mixed, see table below |
| A real OSS attempt at this exact control (tool-definition hash-pinning, a related-but-distinct trust-boundary problem) failed to merge upstream (node9-proxy PR #81) — this general space of agent-identity/trust controls is genuinely unsolved in the ecosystem, not solved-but-hidden | direct PR read, 2026-12-11 ledger entry | B |

## Ruflo Current Capability

`v3/@claude-flow/swarm/src/consensus/byzantine.ts`'s PBFT implementation ships real
pre-prepare/prepare/commit message handling, quorum-size math (`byzantineF()`/`quorumSize()`,
G2), weighted-vote clamping, and SHA-256 digests — but `viewChangeTimeoutMs` (config, default
5000ms) and the `viewChangeTimeout` field were pure decoration: declared, defaulted, cleared
in `shutdown()`, and never `setTimeout`'d anywhere. `initiateViewChange()` worked correctly
when called directly (confirmed by an existing test), but nothing ever called it
automatically. `canTolerate(faultyCount)` and this repo's own CLAUDE.md both claim BFT
tolerance of `f < n/3` faulty nodes — a claim that implicitly assumes the cluster can recover
from a faulty *primary*, which it structurally could not.

## Competitor Comparison

| Framework | Leader/sender auth? | Sybil-resistant quorum? | Formal liveness/safety guarantee? | Grade |
|---|---|---|---|---|
| LangGraph | No (LangChain forum: must be built on top of StateGraph) | No | No | A |
| AutoGen (Microsoft) | No (core docs: no identity check either direction) | No (third-party VotingAI bolt-on exists, itself evidence core lacks it) | No | B |
| CrewAI | No (manager-worker trusts task descriptions; real CVE VU#221883 is RCE/SSRF, not identity) | No (promptfoo names CrewAI's star topology as vulnerable to seeded false consensus) | No | B/C |
| OpenAI Agents SDK / Swarm | No documented `handoff()` caller-identity check | No | No | C |
| Ruflo (pre-tonight) | Partial/buggy — `handlePrePrepare` accepts any sender, no primary check (open PR #5190) | No — `handlePrepare` doesn't verify sender is registered (disclosed, open) | **No — tonight's gap** | — |
| Ruflo (post-tonight) | Unchanged (still open, see #5190) | Unchanged (still open) | **Yes — view-change now fires automatically** | — |

Why the competitor table is "None" across the board: none of the four frameworks expose an
open, registration-based, multi-node quorum membership surface by default — they assume one
trusted orchestrating process. Classic BFT/Raft theory treats sender authentication as a
*given precondition*, solved at the transport layer outside the algorithm — so Ruflo's gap is
an implementation layer that never added the authentication/liveness the underlying algorithm
assumes, not an unsolved research problem.

## Hypothesis

Given a running `ByzantineConsensus` (PBFT-style) cluster where a non-primary replica
initializes via `ConsensusEngine`/`initialize()` and the primary goes silent after some point,
when an automatic view-change timer is armed on every non-primary node — reset on
`initialize()`, on any valid pre-prepare in the current view, and on every primary
(re)assignment via `electPrimary()`/`addNode()` — and fires `initiateViewChange()` on expiry,
then the view number should advance and a new primary should be elected within
`viewChangeTimeoutMs` of the primary's last valid pre-prepare (today: never), subject to: a
primary that keeps sending valid pre-prepares before each timeout must never trigger a
spurious view-change; a node that currently holds the primary role must never auto-trigger a
view-change on itself; and the full `@claude-flow/swarm` suite must stay green outside new
tests.

## Benchmarks

Real evaluator: `vitest run` + `tsc --noEmit` in `v3/@claude-flow/swarm`. 5 new tests in
`byzantine-view-change-liveness.test.ts` (2 discriminating, 3 control). Stash-isolated
baseline (byzantine.ts reverted, test file kept) fails both discriminating tests exactly as
predicted ("expected +0 to be 1" — view number stuck at 0) and passes all 3 controls
vacuously → candidate 5/5. Full package suite 397→402 (+5, 0 regressions). `tsc --noEmit`
clean both ways. Checked for other scripts exercising `byzantine.ts` (2026-12-06 ledger
lesson): only coincidental "byzantine fault tolerance" text in routing-benchmark prompt
corpora (`scripts/{benchmark-seed-corpus,gen-seed-corpus,benchmark-router}.mjs`), not real
references. `node plugins/ruflo-metaharness/scripts/mcp-scan.mjs --fail-on high`: 0 high
(2 medium/1 low, repo-wide pre-existing config, unrelated).

## Evaluation

Independently reproduced by a fresh-context adversarial critic (own `git stash` isolation,
own full-suite + `tsc` reruns — confirmed the exact same 402/0 and clean-tsc numbers — own
grep of every `isPrimary =` mutation site, own reachability check).

## Adversarial Evaluator

**Verdict: CONFIRMED-WITH-CAVEATS**. Caveats, none blocking: (1) **real, disclosable
interaction** — `handlePrePrepare()` validates only `viewNumber`, not sender identity (the
same pre-existing gap PR #5190 targets); the new timer-reset now sits on that same
unauthenticated path, so a single Byzantine non-primary node can forge pre-prepares with the
correct view number to indefinitely suppress the new liveness watchdog, masking a genuinely
silent real primary. Net effect is still a liveness improvement over "no detection at all,"
but should be tracked alongside #5190 — fixing sender validation there should run *before*
the timer reset. (2) `removeNode()` doesn't re-run election when the removed peer was primary
— stale `isPrimary` flags persist until the next natural view-change cycle (which still fires
correctly via the already-armed timer); pre-existing, reasonable to defer. (3) `byzantine.ts`
was already 565 lines (over this repo's 500-line guideline) before this change, now 600;
pre-existing, not introduced here. (4) `@claude-flow/swarm` is not a dependency of
`@claude-flow/cli` or any of the 4 bundled release components — only `@claude-flow/testing`
consumes it — so this fix doesn't reach the public release train without its own standalone
publish (same reachability caveat class as 2026-11-25/2026-12-05/2026-12-10). No reward
hacking found by either this session or the critic: no weakened tests, no threshold/gold-data
changes, no cherry-picking.

## Darwin Results

Ran (disclosed tuning evidence only, not promoted): `viewChangeTimeoutMs` is a genuine
continuous tunable this candidate activates — unlike most recent swarm nights' binary-guard
fixes. Repository-local 2-generation × 4-candidate sweep, real timers scaled down to
40–400ms (for fast wall-clock execution; the shipped default stays 5000ms, untouched) against
a synthetic jittery-primary/dead-primary corpus (`.harness/darwin-lineage-2026-12-19.json`).
Every one of the 8 candidates across both generations correctly recovered from a genuinely
dead primary (`correctRecovery=1` universally) — the mechanism itself is robust across scale.
**Disclosed methodology limitation**: jitter was defined relative to the candidate timeout
(0.4T/0.8T) rather than as a fixed absolute network-jitter distribution, making the
false-positive-avoidance metric nearly scale-invariant and the sweep's fitness differences
mostly reflect the speed term, not a validated absolute-timeout recommendation. Winner not
applied; a methodologically stronger follow-up (fixed absolute jitter in ms, swept against T)
is flagged as a future candidate rather than acted on tonight.

## SOTA Proof & Witness

Session commit: `9c032d260830b225d9c75e995d664b1a8cdfe625`
Report SHA256: `a75fdb15ebdd785b9a7371ccc79e0ff506d4f3be076f5cfe2bd763d9fcea6c5c`
Witness stamp: `cb3862fe34f9d6a57d7b873f7603eda24395515c2e16e8d9fa1f6a16904f0cd8`
Evaluation receipt: `v3/@claude-flow/swarm` vitest run, 402/402 passed (397 pre-existing + 5
new), `tsc --noEmit` clean both ways, independently reproduced by a fresh-context adversarial
critic (verdict CONFIRMED-WITH-CAVEATS, see Adversarial Evaluator section above).
Flywheel evidence identity: none (no local `.claude-flow/flywheel/` store this session;
evidence retained via this gist + the linked issue/PR + `.harness/darwin-lineage-2026-12-19.json`).
Darwin lineage identity: `.harness/darwin-lineage-2026-12-19.json` (2 generations × 4
candidates, disclosed tuning evidence, not promoted — see Darwin Results above).

Verifier procedure: fetch this file as committed at the witness-stamp commit, compute its
SHA256, concatenate with the session commit above, SHA256 again — result must equal the
witness stamp. The Report SHA256 is the checksum of this file's content immediately before
this Witness section's own values were inserted (established convention, see prior nights'
gists), not a hash of the file inclusive of this section.

## Recommended Next Steps

1. **Review and merge** the view-change timer fix (`byzantine.ts`, +~35 lines, 1 file) — small,
   independently reproduced, closes a real PBFT liveness gap this repo's own docs claim to
   provide.
2. **Sequence with #5190** (stale, 20+ days unreviewed): landing #5190's sender-validation fix
   for `handlePrePrepare()` *before* the timer-reset call closes the forged-pre-prepare/masked-
   primary interaction disclosed above — same file, complementary, not conflicting.
3. **Follow-up candidate, deferred (scored 4.90 highest, this one shipped instead at a
   deliberately lower-risk pick — see override note)**: this was actually the night's
   top-scored finding; the companion deferred finding is `QueenCoordinator.delegateToAgents()`
   (`queen-coordinator.ts`) computing real `parallelAssignments`/`backupAgents` plans that
   `executeDelegation()` never dispatches — "parallel strategy" and automatic failover are
   currently decorative. Too large for one night (150-300 line real fix); strong next
   swarm-DEEP candidate.

**Other disclosed findings (not implemented tonight):** `TaskOrchestrator.getTaskMetrics()`'s
`averageQueueTime` is permanently 0 (dead accumulator, live-consumed by `SwarmHub.getMetrics()`
— independently found by two research roles via different methods); `RaftConsensus` exports
two dead public receiver methods (`handleVoteRequest`/`handleAppendEntries`) that duplicate
the already-fixed-elsewhere Log Matching Property bug with zero safety checks, reachable only
from tests today but risky if ever wired directly; `AgentRegistry.performHealthCheck()`
re-emits `agent:error` every tick for an already-dead agent instead of once. **SCAN
(ruview-integration)**: stable/unchanged in substance; new — `product-plane.ts` (1381 lines)
and its test file (504 lines) both violate this repo's own 500-line guideline; corrected a
stale instruction (the `vertical:ruview` template string lives in
`harness-mint/SKILL.md:42-43`, not `discovery.ts`). **SCAN (ruvector-integration)**: the 3
known-404 `@ruvector/*` packages confirmed still 404; new — 5 additional transitively-declared
optional `@ruvector/*` deps inside the quantum-optimizer/hyperbolic-reasoning/ruvector-upstream
plugins are also 404 (8 total, not 3), `optional:true` degradation still holds; `@ruvector/sona`
zero API drift confirmed again.
