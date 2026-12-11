# Security SOTA Report — 2026-12-11

TL;DR: Ruflo's `@claude-flow/mcp` tool registry had zero integrity protection
against a tool's definition silently changing under the same name across
re-registrations — the "MCP rug pull" / Tool Poisoning shape OWASP's MCP
Security Cheat Sheet names as MCP03:2025, and a real, currently-unsolved gap
across the agent-framework ecosystem in 2026. Added definition-hash drift
detection (warn-only, no new dependency) to `tool-registry.ts`, independently
verified by a fresh-context adversarial critic.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| OWASP's MCP Security Cheat Sheet names "Tool Poisoning"/"Rug Pull" as MCP03:2025 and explicitly recommends hashing a tool's *full* definition (description+schema+annotations), not just its description, since annotation-only changes (e.g. flipping `destructiveHint`) silently alter approval behavior | cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet | A |
| CSA's May/Jul 2026 whitepaper and research note independently converge on the same two controls: tool-definition hash pinning + server allowlisting | labs.cloudsecurityalliance.org (two 2026 CSA publications) | B |
| A real open-source hash-pinning attempt (node9-proxy PR #81) was closed, not merged — maintainer cited failing tests. This gap is genuinely unsolved in practice, not solved-but-unpublished | github.com/node9-ai/node9-proxy/pull/81 | B |
| OWASP also names "Supply Chain Attacks" (untrusted/compromised MCP packages from public registries) as its own top-level MCP risk, prescribing checksum/signature verification before install | OWASP MCP Security Cheat Sheet | A |
| 2026 npm supply-chain incidents (Axios Mar, Red Hat namespace Jun, AsyncAPI Jul, Keyv/Cacheable Aug) establish "install whatever `latest` currently resolves to" as a live, exploited vector industry-wide; npm's Jun–Jul install-script defaults only close part of it — Sept 2026's `indexed-btree` payload ran without an install script at all | multiple vendor/press reports, cross-referenced | B/C per incident |

## Ruflo Current Capability

`ToolRegistry` (`v3/@claude-flow/mcp/src/tool-registry.ts`), the live
production registry behind `@claude-flow/mcp`'s server
(`server.ts:125 createToolRegistry(logger)`), stored a raw
`{tool, registeredAt, callCount, ...}` record per tool name with **no**
hash, checksum, or signature anywhere. `register()` with `options.override`
silently replaced a tool's description/schema with zero diff or integrity
check — confirmed by direct code trace tonight, not inherited assumption.
Separately, this session's own control-plane discovery (STEP 0.5) found
this repo's own orchestration docs instruct running `npx metaharness` /
`npx ruvector harness ...`, both of which install-and-execute whatever
`latest` currently resolves to on the public npm registry with no
version pin or integrity check — the OWASP-named supply-chain risk above,
applied to Ruflo's own tooling. That is flagged, not fixed, tonight (see
Recommended Next Steps) — tonight's implemented fix is the registry-side
rug-pull detection, which is smaller, more self-contained, and more directly
testable in one sitting.

## Competitor Comparison

| Competitor | Tool-definition rug-pull protection | Grade |
|---|---|---|
| LangGraph / LangChain | None first-party; OWASP cheat sheet + third-party guards (Arcjet) fill the gap | C |
| AutoGen (Microsoft) | Execution-sandboxing only (Docker executor); not a definition-integrity mechanism | B (different mechanism, not a substitute) |
| CrewAI | `PRE_TOOL_CALL`/`POST_TOOL_CALL` hooks exist but docs tell users to vet servers rather than gate by content hash | B (first-party hook, no hashing) |
| OpenAI Agents SDK | Closest first-party analogue in this set: `needsApproval` + resumable interruption, but that's call-time approval, not definition-hash drift detection either | A (strongest adjacent mechanism, still not this exact control) |

None of the four has shipped tool-definition hash-pinning. This is a
genuine, current, cross-ecosystem gap — not something competitors solved
quietly or deliberately avoided; the one concrete OSS attempt (node9-proxy)
failed to merge. Ruflo closing it tonight is ahead of, not behind, this set.

## Hypothesis

Given a workload where an MCP tool is registered, then later re-registered
under the same name with `options.override` (server reconnect, update, or a
compromised/mutated MCP server), when definition-hash drift detection is
applied to `ToolRegistry.register()`, then a changed description, schema,
category, tags, version, deprecated/cacheable/cacheTTL/timeout should be
detected and surfaced (logged + a `tool:drift-detected` event naming the
changed fields), subject to: (1) a byte-identical re-registration, including
one with reordered object keys or tag order, must NOT be flagged (no false
positives); (2) the tool call itself is not blocked by default — detection
only, to avoid breaking legitimate server restarts without an explicit
opt-in; (3) zero regressions in the existing `@claude-flow/mcp` suite.

## Benchmarks

7 new hand-authored discriminating tests in
`v3/@claude-flow/mcp/__tests__/tool-registry-drift-detection.test.ts`:
no-drift-on-first-registration, no-false-positive-on-identical
re-registration, no-false-positive on key/tag reordering, description-drift
detected with correct field attribution, inputSchema-drift detected,
`tool:drift-detected` event payload (before/after hash), and a control
confirming execution is not blocked by default. Receipt:
`.harness/bench-tool-registry-drift-2026-12-11.json`.

## Evaluation

Real evaluator: `vitest run` inside `v3/@claude-flow/mcp`. Baseline
(git-stash-isolated, fix removed, new test file kept): 1/7 pass, 6/7 fail
with `registry.hasDrifted is not a function` (the lone pass is the
non-discriminating "not blocked by default" control, true on baseline too
since nothing blocks anything there). Candidate: 7/7 pass; full package
suite 180/180 (173 pre-existing + 7 new), 0 regressions; `tsc --noEmit` 0
errors both ways. Production reachability confirmed: `ToolRegistry`/
`createToolRegistry` have no other call sites outside `server.ts`/`index.ts`
in this package. Independent adversarial critique in progress/complete —
see issue for the critic's verdict.

## Darwin Results

Not run. The fix is a binary detection mechanism (hash match / mismatch,
drift true/false) with no continuous or discrete parameter to mutate
without changing what the hypothesis claims — same precedent as every
binary-guard fix since 2026-11-14.

## SOTA Proof & Witness

Evaluated: accepted (post-critique). Evaluator: real `vitest run` inside
`v3/@claude-flow/mcp`. Baseline (git-stash-isolated): new corpus 1/7 pass,
6/7 fail (`registry.hasDrifted is not a function`, equivalent for the
other accessors). Candidate: new corpus 7/7 pass; full suite 180/180
(173+7), 0 regressions; `tsc --noEmit` 0 errors both ways. Independently
reproduced byte-identical by a fresh-context adversarial critic (own
stash/pop, own `tsc` runs, own reachability grep, own extra probes for
deep nested key-reorder and handler-identity) — verdict
CONFIRMED-WITH-CAVEATS, all non-blocking: (1) warn-only is genuinely inert
today — nothing yet subscribes to `tool:drift-detected` or calls the new
accessors from `server.ts`, so this is detection plumbing for a future
consumer, not an active block, and should not be oversold as "prevents" a
rug-pull; (2) a `handler` swap with an unchanged declared description/
schema is not caught (functions aren't hashed) — this detects *definition*
rug-pulls, not implementation swaps; (3) `tool-registry.ts` was already
over the repo's 500-line guideline (548→666 lines), a pre-existing
violation this change makes modestly worse, future extraction recommended.
Reward-hack check (`mcp-scan.mjs --fail-on high`): 2 medium/1 low, 0 high,
byte-identical pre- and post-fix, both findings repo-wide and unrelated.
Darwin: 0 generations, no tunable parameter. Receipt:
`.harness/bench-tool-registry-drift-2026-12-11.json`. See the issue's
Witness section for the full stamp and verifier procedure.

## Recommended Next Steps

1. Add an explicit version pin (or a `doctor`/lint check flagging unpinned
   `npx <pkg>` without `@<version>` in docs/scripts) for `npx metaharness`
   and `npx ruvector harness ...` — this session's own STEP 0.5 found both
   silently install `@latest` with no integrity check, the OWASP-named
   supply-chain risk, applied to Ruflo's own orchestration tooling. Distinct
   from the already-STALE #2630 plugin-registry finding (different
   mechanism: external package execution vs. the Ruflo plugin registry).
2. Extend tonight's definition-hash approach to cover `handler` identity
   as a disclosed, separate concern: a tool whose declared description/
   schema stays identical but whose `handler` function reference changes
   is NOT caught by this fix (functions aren't hashable/serializable) —
   a legitimate declared-contract-vs-implementation tradeoff, but worth
   making explicit rather than silently assuming full coverage.
3. Wire `AgentAuthorizationPropagator`/`McpCallerIdentity` into
   `@claude-flow/mcp`'s HTTP/WS server dispatch (confirmed zero call sites
   repo-wide tonight, same arXiv:2606.28679 "capability gates are not
   authorization" Confused Deputy gap flagged 2026-12-06, still open) — a
   larger, riskier auth-behavior change, correctly scoped for its own night.

SCAN: swarm (confirmed still open: `raft.ts`'s follower-side
`handleInboundRaftMessage()` still does naive append-by-index with no
`prevLogIndex`/`prevLogTerm` check or sender-identity validation, the
leader side was fixed 2026-12-04; `byzantine.ts`'s `handlePrePrepare()`
still never authenticates the sender is the elected primary for the
claimed view, a PBFT leader-impersonation gap — both severity 4/5, flagged
for a future swarm-DEEP night, not fixed tonight, wrong surface);
intelligence (new: `moe-router.ts`'s `saveWeights()`/`loadWeights()` writes
`.swarm/moe-weights.json` via plain `writeFileSync` with no atomicity or
locking — concurrent `MoERouter` instances can race on read-modify-write or
load a partially-written file and silently fall back to fresh re-init,
severity 3/5, deferred).
