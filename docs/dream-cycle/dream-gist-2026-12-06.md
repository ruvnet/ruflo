# Security SOTA Report — 2026-12-06

TL;DR (2026-12-06): `ToolOutputGuardrail` — ruflo's own indirect-prompt-injection
scanner (ADR-131 Phase 1, OWASP ASI01) — shipped tested in
`@claude-flow/security` with **zero call sites** in live MCP dispatch. The
repo's own `docs/security/owasp-agents-2026-mapping.md` names wiring it into
MCP tool dispatch as "the next wave." This cycle wires exactly that: an
opt-in `scanToolOutput` policy flag that scans every `tools/call` result in
the stdio dispatcher and rejects critical-severity findings. 0 regressions,
independently reproduced by an adversarial critic (CONFIRMED-WITH-CAVEATS).

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| CrewAI's trust-based MCP posture (no authorization layer, just a disclaimer) enabled a real CERT/CC-advisoried exploit chain (prompt injection → Code Interpreter → arbitrary file read/SSRF/RCE, incl. a Docker-unavailable sandbox-escape fallback) | CERT/CC VU#221883 (2026); docs.crewai.com/v1.15.48/en/mcp/security | A |
| Microsoft's Agent Framework safety docs state plainly tools are invoked without approval by default; its new **FIDES** feature does deterministic label-based policy checks pre-call — still experimental | learn.microsoft.com/agent-framework/agents/safety; devblogs FIDES post, May 2026 | A |
| An MCP-control-plane confused-deputy exploit ("AutoJack") chained a browser agent into AutoGen Studio via an auth-middleware opt-out | microsoft.com security blog, Jun 18 2026 | A |
| MCP's own spec scopes security guidance almost entirely to auth/token hygiene (anti-passthrough, resource-bound tokens, anti-confused-deputy OAuth) — it explicitly does **not** define call-time authorization policy; that's left to the host | modelcontextprotocol.io spec, 2026-07-28 revision | A |
| "Capability Gates Are Not Authorization" audited 3 agent frameworks and found none ship a default fail-closed per-call authorization gate — directly matches two of ruflo's own unwired primitives (`AgentAuthorizationPropagator`, `McpCallerIdentity`) | arXiv:2606.28679 (Jun 2026) | A |
| MCP tool-poisoning "rug pull" (schema silently mutated post-approval) has no detection anywhere in ruflo; CSA recommends hashing the full tool schema, not just the description | CSA whitepaper, May 2026; OWASP ASI04 | C (practitioner) |

No competitor ships an automated, native, per-tool-call authorization engine
today — OpenAI's `needsApproval` and MS FIDES are the only two real native
attempts, and FIDES is explicitly experimental. That gap is real and
industry-wide, not a ruflo-specific failing; MCP itself deliberately pushes
semantic authorization to the host layer ruflo's MCP server sits in.

## Ruflo Current Capability

`MCP_TOOL_CAPABILITY` (`policy-enforcer.ts`) has been incrementally traced
across four prior nights (2026-11-26 shell/network/fileWrite base case,
2026-12-01 `github_*`, 2026-12-02 `browser_*`, plus a disclosed-not-fixed
2026-12-05 scan finding covering 9 more `fetch()` sites — see below). That
pattern closes OWASP "Insecure Tool Integration"-shaped bypass gaps one
traced subset at a time. Separately, and un-touched by any of that work,
`ToolOutputGuardrail` (ASI01, content-boundary defense) sat fully built,
unit-tested, and completely unwired — a different OWASP category
(Agent Goal Hijacking via indirect injection) that no amount of
capability-tracing closes, since it's about *what a tool returns*, not
*what a tool can do*.

## Competitor Comparison

(see table above — MCP spec, CrewAI, Microsoft, and the arXiv capability-gates
audit all double as the competitor comparison for this surface)

## Hypothesis

Given an MCP stdio `tools/call` dispatch in `MCPServerManager.handleMCPMessage`,
when `.harness/mcp-policy.json` sets `scanToolOutput: true` (opt-in,
`RUFLO_MCP_ENFORCE_POLICY=1`), then a tool result carrying a critical-severity
indirect-injection pattern (instruction-override, embedded chat-template
frames, exfiltration phrasing) should be rejected rather than returned to the
caller, subject to: content with no injection pattern passes through
byte-for-byte unchanged (zero false-positive overhead); the flag defaults to
false/undefined with zero behavior change; a `reject` action empties the
content and signals a policy-denial error, never silently passing unsafe
content through. Frozen before evaluation.

## Benchmarks / Evaluation

Real evaluator: the repo's own `vitest` suite + `tsc --noEmit`, stash-isolated
baseline-vs-candidate (repo convention for this bug class, not a synthetic
benchmark corpus).

- Baseline (`git stash`): `mcp-policy-enforcer.test.ts` 143/147 passed (4
  pre-existing failures — a root-execution quirk in an "unwritable dir" test
  and a pre-existing `@claude-flow/cli-core` workspace build-link gap, both
  unrelated to this change). `tsc --noEmit`: 522 pre-existing errors (same
  `cli-core` gap).
- Candidate: 150/154 passed (same 4 pre-existing failures, +7 new tests all
  green — 5 unit tests on `scanToolOutput()`, 2 end-to-end through the real
  `MCPServerManager` dispatcher with a mocked tool result). `tsc`: 522 errors,
  0 new.
- Independently reproduced by a fresh-context adversarial critic (own
  stash/pop cycle, own test + tsc runs): delta confirmed zero both ways.
  Verdict **CONFIRMED-WITH-CAVEATS**: (1) the underlying guardrail's regex
  patterns don't catch zero-width-space-split or homoglyph-substituted
  injection phrases — a real but pre-existing bypass in the already-shipped
  detection patterns, out of scope tonight; (2) recommend a future regression
  test tying `scanToolOutput` to the disabled-enforcement/malformed-policy
  fail-closed paths together (currently tested independently).
- Reward-hack check: native `metaharness mcp-scan` unreachable this session
  (local CLI unbuilt — same recurring gap as 2026-11-28/12-01/12-02); the
  external `npx metaharness` package has no equivalent subcommand. Manual
  diff review (by both this session and the critic) found no test weakening,
  no gold-data changes, no cherry-picked runs — every new assertion is a pure
  addition to the existing test file.

## Darwin Results

Skipped — this is a binary wiring fix (call the existing guardrail or don't)
with no exposed tunable parameter; the guardrail's own severity→action policy
was deliberately left at its tested defaults rather than exposed for tonight,
to keep the patch to one conceptual change. Same reasoning as every
correctness/wiring fix since 2026-11-14.

## SOTA Proof & Witness

Session commit (parent): `c2949a38abfbcd697aceec44a28e2aab90bdbe99`.
Evaluation receipt identity: `mcp-policy-enforcer.test.ts`, +7 tests (5 unit
+ 2 integration), baseline 143/147 → candidate 150/154, 0 regressions,
`tsc --noEmit` 522/522 pre-existing errors, 0 new. Witness stamp computed
over this file's final content + the session commit, published in the PR
description (see PR "Witness" section) — not embedded here since hashing a
file that embeds its own hash is circular.

## Scan Findings: intelligence

Filtered-ANN literature (arXiv:2509.07789, 2508.16263; Qdrant ACORN) shows
naive post-filter-then-discard HNSW search (ruflo's `hnsw-index.ts`
`searchWithFilter`, ~line 392) degrades badly at low filter selectivity vs.
filterable-index variants — Grade B, a real but un-benchmarked-in-repo gap,
not pursued tonight (wrong surface). ReasoningBank (arXiv:2509.25140) and
ruflo's dual parametric (EWC)/non-parametric (ReasoningBank) consolidation
approach look well-aligned with where the field is heading — informational.

## Scan Findings: swarm

**Real, Grade-A, directly-verified code finding, not previously flagged**:
`v3/@claude-flow/swarm/src/consensus/raft.ts`'s leader-side `appendEntries()`
got proper prevLogIndex/prevLogTerm checks on 2026-12-04 (#5248/#5249), but
the follower-side receiver, `handleInboundRaftMessage()` (lines ~102-150),
still does naive append-by-index with its own comment admitting "full
prevLogIndex/prevLogTerm conflict resolution is the next refinement." A
follower can accept log entries out of consistency order over this transport
path even though the leader now computes the proper check. Patchable by
mirroring the leader-side logic into the receiver branch. Good candidate for
a future swarm-DEEP night. (AdaptOrch, arXiv:2602.16873, and LLMRouterBench,
arXiv:2601.07206, were also surfaced — both point to eval-harness work, not
quick patches.)

## Recommended Next Steps

1. **Close the disclosed 2026-12-05 `allowNetwork` tracing gap first** —
   that night's own scan already traced all 9 remaining untraced `fetch()`
   call sites (`seraphina_guidance`, 8 `x_federation_*` tools plus
   `x_federation_join`, `agent_execute`/`workflow_execute`, ≥5
   `managed_agent_*` tools) and scored the finding 4.65/5, higher than
   tonight's own candidate would have scored under the same rubric — it was
   deferred, not rejected, because that night's performance candidate won on
   its own slot. This is now the 5th instance of the
   `MCP_TOOL_CAPABILITY`-tracing pattern (after 11-26/12-01/12-02, plus this
   session's own independently-found `session_export` fileWrite gap) — worth
   doing as a single consolidated pass rather than a 6th one-tool-at-a-time
   night.
2. Human review + merge of `dream/2026-12-06-security`'s `ToolOutputGuardrail`
   wiring, then extend the same pattern to the memory-read path (ADR-131
   Phase 3) named as the next item after MCP dispatch.
3. Fix `handleInboundRaftMessage()`'s follower-side log-matching gap
   (swarm scan finding above) on a future swarm-DEEP night — mirror the
   already-fixed leader-side logic from #5249.
