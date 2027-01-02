# Security SOTA Report — 2026-12-26

TL;DR: `.harness/mcp-policy.json` declares `"defaultDeny": true` as the implementation of ADR-022's "default-deny posture" for Ruflo's MCP tool-call governance, and an operator reading that file would reasonably believe tool calls are denied unless explicitly allowed. They are not. `checkCapabilityAllowed()` (`v3/@claude-flow/cli/src/mcp-tools/policy-enforcer.ts`), the function `evaluateToolCall()` delegates to for the `allowShell`/`allowNetwork`/`allowFileWrite` capability check, never reads `defaultDeny` — an operator who sets it `true` while leaving one of those three flags unset for a real-shell/network/fileWrite tool (`terminal_execute`, `github_*`, 28 `browser_*` tools, etc.) silently gets ALLOW, not DENY, for that capability. This is the same "declared-but-dead governance control" bug shape this exact file has had fixed four times already since 2026-11-26 (`auditLog`, `maxToolCallsPerTurn`, the capability table itself, `scanToolOutput`) — this time for the field whose very name promises the opposite of what the code did. Fixed with a 1-file, ~25-line additive change; two other declared-but-dead fields in the same interface (`dangerousPatterns`, `approvedServers`) were found to be **not safely fixable at this call site** and are disclosed, not cosmetically patched.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| MCP's sampling/createMessage path requires host/user review (human-in-the-loop) before fulfilling or returning a request — a MUST in the spec, not a SHOULD | Model Context Protocol specification, Sampling section (2025-06-18/2025-11-25 revisions) | A |
| IBM's MCP Context Forge (ADR-0041, Feb 2026) adds caller-identity propagation and mandates separate upstream sessions per user — the first shipping implementation of MCP caller-identity isolation, built as a gateway add-on specifically because the protocol itself has no identity primitive | ibm.github.io/mcp-context-forge, ADR-0041 | A |
| A March 2026 arXiv measurement of 6,137 live MCP servers found "caller identity confusion" pervasive — tool invocations are model-mediated with no protocol-level notion of effective caller | arXiv:2603.07473v1 | B (large-N preprint) |
| Microsoft's Agent Governance Toolkit (Apr 2026) ships DID-based Ed25519 agent identity + an Inter-Agent Trust Protocol specifically because Microsoft's own Agent Framework ships with no cross-agent trust control | opensource.microsoft.com/blog/2026/04/02 | A |
| DeepSeek-V3's aux-loss-free (bias-only) MoE load balancing, independently adopted by Qwen3/Llama4/Kimi K2, removes the gradient-interference pattern Ruflo's own MoE router still has | arXiv:2412.19437 + convergent independent adoption | B |

## Ruflo Current Capability

`.harness/mcp-policy.json` ships `defaultDeny: true` alongside `allowShell: false`/`allowNetwork: false`/`allowFileWrite: false` (all three already explicit, so tonight's fix changes nothing for the live shipped policy). `policy-enforcer.ts`'s `checkCapabilityAllowed()` is the sole function that reads these three capability flags, called from `evaluateToolCall()`, itself wired into all three stdio `tools/call` dispatchers (confirmed: the separate HTTP/WS path in `@claude-flow/mcp` does not call this module at all — a distinct, disclosed, pre-existing scope limit, unchanged tonight). Before tonight, `defaultDeny` was parsed into the `McpPolicy` type and read nowhere else in the codebase (confirmed by repo-wide grep across `v3/`) — a pure no-op field.

## Competitor Comparison

| System | Automatic capability default-deny with declared-intent verification | Tool-definition integrity / rug-pull defense | Caller-identity propagation into tool calls |
|---|---|---|---|
| LangGraph / LangChain | Manual per-node permission config, no fail-safe default-flip mechanism | No (closest: LangSmith Tool Gateway, user/agent/profile scoping, no definition hashing) | Partial — Tool Gateway scopes calls but never forwards the upstream token (B) |
| AutoGen / MS Agent Framework | N/A — AutoGen frozen since 2025-10-02; Agent Framework explicitly defers auth to the caller's own client SDK (A, official doc) | No | None native (A, official doc: "does not handle authentication... for external services") |
| CrewAI | Manual least-privilege credentials, no governance-field verification step | No | None — docs push per-call authorization to the MCP server builder, not the framework (A, own docs) |
| OpenAI Agents SDK | Manual per-agent handoff config | `needsApproval` is the closest adjacent mechanism, still not definition-hash integrity | No public mechanism found (C) |

None of the four verify that a declared governance *intent* field in a policy file is actually enforced by the code reading it — this isn't a deliberately-scoped gap so much as a maturity gap: these frameworks' policy surfaces are newer and smaller than Ruflo's own four-fields-deep `McpPolicy`, so they haven't yet accumulated the kind of "field added, enforcement code never caught up" drift this fix addresses. The caller-identity and tool-poisoning comparisons are carried forward unchanged from 2026-12-10/2026-12-11's research (still genuinely open ecosystem-wide, confirmed again tonight via IBM's and Microsoft's 2026 gateway-layer add-ons, which exist specifically because the orchestration frameworks don't solve this themselves).

## Hypothesis

Given an MCP client issuing `tools/call` requests while `RUFLO_MCP_ENFORCE_POLICY=1` and the operator's `McpPolicy` sets `defaultDeny: true` with `allowShell`/`allowNetwork`/`allowFileWrite` left unset for a tool in `MCP_TOOL_CAPABILITY`, when `checkCapabilityAllowed()` is extended to deny that call (instead of silently allowing it), then a tool call that the operator's declared policy intends to deny should actually be denied, relative to the current baseline where `defaultDeny` is parsed but never consulted, subject to: an explicit `true`/`false` on the capability flag itself must still take precedence over `defaultDeny` either way; every existing policy shape (including the live shipped `.harness/mcp-policy.json`) must be byte-for-byte behaviorally unchanged; and the existing `@claude-flow/cli` test suite must show zero regressions beyond pre-existing/environmental failures.

**Result: evaluated, ACCEPT (post-critique).**

## Benchmarks / Evaluation

Real evaluator: vitest, baseline vs. candidate isolated by swapping only the implementation file (a full `git stash` would also revert the new test file, hiding the discriminator instead of failing it).

- Candidate: `__tests__/mcp-policy-enforcer.test.ts` — 197 tests, 4 failed / 193 passed (reproduced twice, byte-identical). The 4 failures: 3x an unwritable-log-path simulation defeated by running as root in this sandbox, 1x a missing `@claude-flow/cli-core` package resolution — both pre-existing/environmental.
- Baseline (implementation reverted, test file kept at candidate state): 42 failed / 155 passed — same 4 pre-existing failures, plus all 38 new `defaultDeny`-discriminating tests (1 direct + 37 over every `MCP_TOOL_CAPABILITY` entry) failing exactly as predicted. Every new *control* test (outside-table tool unaffected, explicit-`true` wins, explicit-`false` reason text identical, `defaultDeny:false`/unset unchanged, live-policy byte-for-byte-unaffected) passed on baseline too, as it should.
- 6 other referencing test files run together: 245 passed, 2 skipped, 0 failed — zero regressions.
- `tsc --noEmit -p .`: 523 errors both before and after, byte-identical — all pre-existing (unbuilt `@claude-flow/cli-core` workspace package).
- `mcp-scan.mjs --fail-on high`: worst=medium, 0 high, unchanged.

**Independent adversarial critique** (fresh-context subagent, own diff read, own hand-trace of the pre-fix gap, own two test runs, own tsc runs both ways, own mcp-scan run, own attempt to break the fix via `{defaultDeny:true, allowShell:true}` and the live shipped policy): **CONFIRMED**, no caveats that change the verdict. Confirmed `approvedServers`/`dangerousPatterns`/`requireApprovalForDangerous` have zero other read sites in `v3/` and that disclosing rather than cosmetically wiring them was correct, not a cop-out.

## Darwin Results

Not run — binary enforcement logic (deny/allow), no tunable parameter to evolve. Same precedent as every binary-guard fix on this surface since 2026-11-14 (ToolContext callerId, ToolRegistry hash-drift, per-connection session isolation, etc.).

## SOTA Proof & Witness

See the Witness section below.

## Recommended Next Steps

1. **Do not attempt to wire `dangerousPatterns`/`requireApprovalForDangerous` into `evaluateToolCall()` as-is.** Tonight's research found the shipped `dangerousPatterns` regex values (`"Bash\\(rm\\b"`, etc.) are shaped for Claude Code's own native `Bash(cmd)` tool-permission syntax, not an MCP `toolName` string (`terminal_execute`, `github_pr_manage`, ...), and `evaluateToolCall()` is never passed the raw call arguments to match against. A future attempt needs a real design decision first: what "dangerous" means for an MCP tool call, and where the argument string to match against comes from — not a literal wire-up that would compile, pass tests, and never actually fire.
2. **`approvedServers` needs a multi-server context that doesn't exist yet** — both stdio `evaluateToolCall()` call sites (`mcp-server.ts`) dispatch this single server's own tools directly; there is no "which upstream MCP server" value in scope to compare against. Revisit if/when Ruflo's MCP layer gains a proxy/gateway mode with multiple named upstream servers.
3. **The MCP `sampling/createMessage` path (`v3/@claude-flow/mcp/src/sampling.ts`) is a second, larger, and currently un-gated real-LLM-invocation surface** — it never reaches `policy-enforcer.ts` at all (that module is `tools/call`-only by its own documented scope), has no human-in-the-loop approval despite the MCP spec requiring one, and no audit trail or cost ceiling. Larger (~60-120 lines, 1-2 files) than tonight's patch and scored highest (4.80/5) by tonight's Deep Researcher role — deliberately deferred to a future night given 14 of the last 14 dream-cycle PRs are still unmerged and this patch needs a genuinely new approval-hook mechanism, not just wiring an existing field.

## Witness

- Session commit: `497369ce8b090225285708bc6aaa2e2f89926465`
- Report SHA256: `b5efba1c9e82a44a7fbcfb8e27014d71687ba08b1513225f293d37dc68e59182`
- Witness stamp (sha256 of report-hash + session-commit): `0fbe322bf1d94b5597e40af837dafb89506618a8a4da84056bb5c3dc95315afc`
- Evaluation receipt identity: `__tests__/mcp-policy-enforcer.test.ts` (197 tests, 4 pre-existing/environmental failures, 193 passing incl. 42 new, independently reproduced by adversarial critic: baseline 42 failed/155 passed, candidate 197/4-failed byte-identical); 6-file related-test run (245 passed/2 skipped/0 failed); `tsc --noEmit` 523/523 byte-identical both ways; `mcp-scan.mjs --fail-on high` worst=medium/0 high.
- Flywheel evidence identity: this gist + tonight's issue/PR body + independent adversarial critique (verdict CONFIRMED, no caveats changing the verdict).
- Darwin lineage identity: n/a — binary guard, no tunable parameter, not run (see Darwin Results).

Verifier procedure: fetch this file at the commit it was added in, compute its SHA256, concatenate with the session commit above, compute SHA256 again — the result must equal the witness stamp.
