# MCP Caller-Identity Confusion SOTA Report — 2026-12-16

TL;DR: in 2026, MCP (Model Context Protocol) authorization research converged on a
specific, named failure mode — "caller identity confusion" — where a server
authenticates a connection once but never ties that identity to individual tool
calls, so every caller looks the same to any per-tool policy. `@claude-flow/mcp`'s
HTTP transport had exactly this gap: solid connection-level bearer auth, but zero
caller identity reaching its own (already-built, currently unused) `ToolAuthorizer`
hook. Fixed additively tonight for the HTTP/SSE path; WebSocket and a second,
independent MCP implementation in `@claude-flow/shared` are disclosed, not fixed.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| "Caller Identity Confusion in MCP-Based AI Systems" formally names this gap: auth not bound to the calling identity per-invocation enables "authorization reuse across invocation contexts" | arXiv:2603.07473 (Mar 2026) | A |
| OWASP MCP Security Cheat Sheet recommends scoped, per-server/per-tool credentials and audience-bound tokens, not session-wide trust | OWASP (official) | A |
| MCP spec treats authorization as OPTIONAL and defines it at connection/server granularity — one token validated once grants everything the server exposes; per-tool scoping is left to implementers | spec.modelcontextprotocol.io (2026-07-28 text) | A |
| CSA whitepaper names token-passthrough/confused-deputy at the tool-invocation boundary as a live MCP risk class | CSA (May 2026) | B |
| WorkOS (Jul 2026) and Gravitee independently: "scopes must be per-tool, not per-server" | vendor, cross-checked | B |

## Ruflo Current Capability

`v3/@claude-flow/mcp/src/transport/{http,websocket,guard}.ts` already does the
connection-level security right: loopback-default binding refusal
(`assertSafeBind`), DNS-rebinding/Origin checks (`refuseOpenRequest`), and
bearer-token auth with a proper no-early-exit, timing-safe comparison
(`matchesConfiguredToken`). None of that was reopened tonight — it's solid.

The gap was one level up: `tool-registry.ts` already ships a `ToolAuthorizer`
hook (`setToolAuthorizer`/`requireToolAuthorization`, fail-closed on throw) —
but `ToolContext` carried no caller-identity field at all, and the single
`MCPRequest` object that reaches the server after auth succeeds carries only
the raw JSON-RPC body. Structurally, any authorizer plugged into that hook
could never tell two different valid bearer tokens apart. This is distinct
from (and does not reopen) the already-fixed `ToolRegistry` definition-hash
drift detection (2026-12-11), `ToolOutputGuardrail` wiring (2026-12-06), or
the CLI's own `McpCallerIdentity` Ed25519 work in `policy-runtime.ts`
(2026-08-26) — all of those are separate mechanisms in separate code paths.

## Competitor Comparison

| Framework | Per-tool/per-caller authorization on a shared tool registry? | Grade |
|---|---|---|
| LangGraph | No framework feature; `ToolNode` executes by name with no caller-aware policy check. Left to the hosting app. | C |
| AutoGen (Microsoft) | No primary-source evidence found of a built-in mechanism despite targeted search; industry commentary treats this as unsolved, not AutoGen-specific. | C |
| CrewAI | Ships org-level RBAC (CrewAI AMP) on resources, not demonstrated to be per-tool-per-agent inside one crew; third parties (Cerbos, `crewai-agentlock`) fill the real gap. | C |
| OpenAI Agents SDK | Real, partial: per-server `ToolFilter` gives each `Agent` a different tool subset from one MCP server — actual per-agent scoping, shipped — but it's client-side discovery filtering, not server-side enforcement, and a known bug (openai-agents-js#695) let one agent's cached filter leak to another, defeating the isolation. | B |

No framework ships server-side, per-principal least-privilege tool authorization
as a first-class, enforced feature on a shared MCP server. This isn't Ruflo
alone falling behind a solved industry standard — it's a genuine, named,
2026-active research gap that the spec itself declines to close. OpenAI's SDK
is the closest, and even it is enforcement-light.

## Hypothesis

Given an `@claude-flow/mcp` HTTP server with `requireToolAuthorization`
enabled and multiple valid bearer tokens configured, when a `callerId`
derived from the matched token (`sha256(token).slice(0,12)`, never the raw
secret) is threaded into `ToolContext`, then a registered `ToolAuthorizer`
should be able to distinguish between two different valid callers in the
same process — relative to today's baseline where `ToolContext` carries no
caller-identifying field at all — subject to: (1) zero behavior change when
auth is disabled or no authorizer is registered; (2) the raw token must never
appear in `callerId`, logs, or `ToolContext`; (3) no regression in the
existing `@claude-flow/mcp` suite.

## Benchmarks

7 hand-authored discriminating unit tests (`__tests__/caller-id-threading.test.ts`),
run against a real `HttpTransport` instance over real HTTP — not a mocked
dispatch path. See `.harness/bench-caller-id-threading-2026-12-16.json` for
the full receipt.

## Evaluation

Stash-isolated baseline: 2/5 of the first draft's discriminating tests failed
exactly as predicted (both sides `undefined`); 182/182 pre-existing suite
unaffected. Candidate: 189/189 (182 pre-existing + 7 new), 0 regressions,
`tsc --noEmit` clean both ways. An adversarial self-critique pass (performed
before Darwin/witness, not after) found the first draft's conditional
assignment (`if (callerId) message.callerId = callerId`) left an
attacker-controlled `callerId` in the raw request body untouched whenever
auth was disabled — a client could plant a forged `callerId` to impersonate
another principal. Verified real by reverting just that one line and
re-running: the spoof-detection test failed exactly as expected. Fixed by
making the assignment unconditional (trusted value or `undefined`, always
overwrites client input); re-verified 7/7 and 189/189 after restoring.
`mcp-scan.mjs --fail-on high`: 0 high, findings byte-identical to recent
prior nights (repo-wide, unrelated).

## Darwin Results

Skipped — binary/structural identity-threading fix (callerId
present-with-correct-value vs. absent), no continuous or discrete tunable
parameter in scope, same precedent as every structural fix since 2026-11-14.

## SOTA Proof & Witness

Session commit: 9c032d260830b225d9c75e995d664b1a8cdfe625
Branch: dream/2026-12-16-security
Evaluation receipt: `.harness/bench-caller-id-threading-2026-12-16.json`
Report SHA256: `95a84cbf8034a3d8f750599a0dc6ef3609f8dcb16557e60e44d0a28d6dcd22ea`
Witness stamp: `3b64f200e415f2d5d39da4e4ac0a8d12d971dafa26068f7f93c23d1dffb995da`

Verifier: fetch this file as committed before this section's own final
values were filled in, SHA256 it, concatenate with the session commit above,
SHA256 again — the result should equal the witness stamp.

## Recommended Next Steps

1. Extend the same `callerId` threading to `transport/websocket.ts` — needs real
   identity plumbing first (today's single `server.ts: currentSession` field
   is shared across concurrent WS connections, a pre-existing correctness
   bug independent of this fix), so deliberately deferred rather than rushed.
2. Apply the equivalent fix to `v3/@claude-flow/shared/src/mcp/transport/http.ts`,
   which has the identical gap (confirmed via grep tonight) — it's a second,
   independent, non-bundled-leaf implementation, needing its own standalone
   publish bump per CLAUDE.md's release rules.
3. Investigate why this repo carries three parallel MCP server implementations
   (`@claude-flow/mcp`, `@claude-flow/shared/src/mcp/`, and
   `@claude-flow/cli/src/mcp-server.ts`'s hand-rolled `MCPServerManager` — the
   one `npx ruflo mcp start`'s default stdio transport actually runs) — a
   genuine architecture question for a future `architecture-reviewer` pass,
   not resolved tonight.
