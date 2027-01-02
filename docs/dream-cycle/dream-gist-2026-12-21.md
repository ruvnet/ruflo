# MCP Security SOTA Report — 2026-12-21

TL;DR: `@claude-flow/mcp`'s `MCPServer` answers every client through one server-wide `currentSession` field. Two concurrent WebSocket clients collide: the second client's `initialize` silently overwrites which session the first client's `tools/call`/`resources/subscribe`/`sampling/createMessage` resolve to. This is not a theoretical 2026 concern — it is the exact bug class the official MCP Python and Ruby SDKs shipped and patched this year (CVE-2026-52869, CVE-2026-33946), and an empirical paper (arXiv:2603.07473) found it live in 46.4% of 6,137 surveyed MCP servers. Fixed for both WebSocket entry points via a per-connection session map; the plain HTTP request/response path and a separate, unreachable-today `@claude-flow/shared` copy of the same bug are disclosed, not fixed tonight.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| OWASP Top 10 for Agentic Applications 2026 names Identity/Privilege Abuse (ASI03) and session-binding as a mitigation | genai.owasp.org, published 2025-12-09 | A |
| MCP Python SDK session routing trusted a client-supplied session ID with no principal check (CVE-2026-52869, CVSS 7.1) | SentinelOne/NVD, fixed in mcp 1.27.2 | A |
| MCP Ruby SDK shipped the identical session-hijack-via-known-ID class (CVE-2026-33946) | NVD, fixed 0.9.2 | A |
| arXiv:2603.07473 measured caller-identity confusion across 6,137 real MCP servers: 46.4% insecure/cached/reused authorization | arXiv, submitted 2026-03-08 | A |
| MCP spec itself: "treat Mcp-Session-Id as untrusted input and never tie authorization to it"; SEP-2567 moves toward sessionless, per-request identity | modelcontextprotocol.io 2025-11-25 spec + SEP | A |
| MCP's deprecated WS transport had a cross-site WS hijack bug (CVE-2026-59950); reference SDK's eventual answer was to drop WS in v2 rather than fix multi-connection disambiguation | NVD/SecureLayer7 | B |

## Ruflo Current Capability

`v3/@claude-flow/mcp/src/server.ts:93` (`private currentSession?: MCPSession`) is read by 7 call sites (rate limiting, `handleInitialize`, `handleToolsCall`, `handleToolExecution`, `handleResourcesSubscribe`/`Unsubscribe`, `handleSamplingCreateMessage`, `getOrCreateSession`) and is overwritten wholesale by every `initialize` call, on every transport, with no per-connection disambiguation. A direct trace (two `initialize` calls with distinct connection identities, then one `tools/call` each) confirmed both calls resolve to the *same* (second) session — a reproducible 100%-collision rate for the 2-concurrent-client case. `@claude-flow/mcp` previously shipped `#4674` (session-capacity eviction) and `callerId`-threading work was *claimed* for the HTTP transport on 2026-12-16, but `git log -S"callerId"` on the affected files shows zero matches — that fix does not appear to have landed as described.

## Competitor Comparison

| Capability | Ruflo (before tonight) | LangGraph | AutoGen | CrewAI | OpenAI Agents SDK |
|---|---|---|---|---|---|
| Per-connection caller identity, HTTP | global singleton | per-request middleware (official docs) | tenant ID passed as tool arg | same pattern | no published multi-connection story |
| Per-connection caller identity, WebSocket | global singleton (broken) | no first-party MCP-server-over-WS story | none found | none found | no official doc found |
| Published spec/design for N-concurrent-connections-one-socket | none | none | none | none | none |

None of the four competitors publish a solution to the *exact* shape of Ruflo's bug, because none of them are commonly deployed as a long-lived, multi-client MCP *server* holding one persistent socket. That is a shared ecosystem gap (confirmed by the MCP spec's own avoidance of mandating per-connection disambiguation — SEP-1288 instead sidesteps it by allowing only one active connection per session), not evidence Ruflo is uniquely behind. The real, closest precedent is the reference MCP SDKs' own CVEs above.

## Hypothesis

Given concurrent client connections (≥2) to the `@claude-flow/mcp` server over WebSocket, when request/session identity is bound per-connection (a connection-id-keyed session map threaded from `WebSocketTransport`/`HttpTransport`'s embedded WS server through `RequestHandler` into `MCPServer`, replacing reliance on the single `currentSession` field), then cross-client session/tool-call misattribution — measured as the fraction of Client B's post-initialize requests that resolve to Client A's session — should drop from a reproducible ~100% to 0%, subject to: (1) the single-connection/stdio/plain-HTTP case stays byte-identical; (2) no session's `ToolContext`/authorization decision is ever resolvable from a different connection's identity; (3) the full existing `@claude-flow/mcp` test suite continues to pass with zero regressions.

## Benchmarks

Real evaluator: `vitest run` + `tsc --noEmit` in `v3/@claude-flow/mcp`. 4 new tests in `__tests__/connection-session-isolation.test.ts`, written against a stash-isolated baseline using the same direct-`handleRequest`-call harness as the pre-existing `__tests__/session-capacity-4674.test.ts`.

## Evaluation

- Baseline (git-stashed source, test file present): 1/4 new tests fails exactly as predicted (cross-client collision reproduced — both connections resolve to the same, second, session); 3/4 pass (stdio-fallback control, a resource-subscribe/unsubscribe smoke test, and a termination-cleanup test that correctly errors pre-fix without needing the fix to pass).
- Candidate (stash popped): full package suite 182/182 → 186/186 (182 pre-existing + 4 new), 0 regressions. `tsc --noEmit`: 0 errors, both baseline and candidate.
- `node plugins/ruflo-metaharness/scripts/mcp-scan.mjs --fail-on high`: 2 medium/1 low, 0 high — identical, repo-wide, unrelated to this diff.
- Independent adversarial critique (fresh context, own `git stash`/pop reproduction, own full-suite + `tsc` runs, own `currentSession` grep, own WeakMap-ordering trace, own reachability trace): **CONFIRMED-WITH-CAVEATS**. All claimed numbers independently reproduced exactly. No blocking issues. Reachability independently confirmed *live*, not latent: `v3/@claude-flow/cli/src/mcp-server.ts` imports and instantiates `createMCPServer` from `@claude-flow/mcp` (the `cli mcp start` path), and `@claude-flow/mcp` is one of the 4 bundled `INTERNAL_RUNTIME_PACKAGES` — this ships with the public train. Non-blocking caveats: (1) a narrow same-connection race (a `tools/call` arriving before its own `initialize` finishes) can mint one orphaned `SessionManager` entry — pre-existing shape, not introduced or worsened by this fix, out of scope; (2) plain HTTP POST path and the `shared/mcp` duplicate (see below) remain on the old singleton behavior, both correctly disclosed rather than silently glossed over.

## Darwin Results

Skipped. This is a binary structural fix (per-connection identity threading) with no tunable numeric parameter in scope — same precedent as every similarly-shaped structural fix in this repo since 2026-11-14.

## SOTA Proof & Witness

- Session commit: `9c032d260830b225d9c75e995d664b1a8cdfe625`
- Evaluation receipt identity: `.harness/bench-mcp-connection-session-isolation-2026-12-21.json`
- Darwin lineage identity: n/a (skipped — binary structural fix, no tunable parameter)
- Report SHA256: computed over this exact file at publish time; see the issue/PR for the final value and the witness stamp derived from it (`sha256(report_sha256 + session_commit)`), per STEP 16 of the Dream Cycle protocol.

## Recommended Next Steps

1. Extend the same per-connection identity contract to the plain HTTP request/response path once the MCP ecosystem's session-identity direction (SEP-2567 sessionless / per-request token) stabilizes — inventing a bespoke `Mcp-Session-Id`-echo contract ad hoc tonight was judged riskier than deferring to the spec's own evolving answer.
2. Port the identical `currentSession`-singleton fix to `v3/@claude-flow/shared/src/mcp/server.ts` — a separate, diverged (771 vs 1210 line) copy of the same server with the identical bug, publicly exported from `@claude-flow/shared`'s `package.json` (`"./mcp"`), with zero in-repo importers today but real for any direct npm consumer.
3. Trace and fix the remaining ~9 ungated `fetch()`/`ws`-performing MCP tools (`seraphina_guidance`, `x_federation_*`, `agent_execent`/`workflow_execute`, `managed_agent_*`) under `MCP_TOOL_CAPABILITY` — confirmed still open at `v3/@claude-flow/cli/src/mcp-tools/policy-enforcer.ts:236-273`, deferred three times already under precedent; also worth reconciling with the separate, unused `classifyMcpTool()` heuristic in `policy-runtime.ts` that *would* flag several of these as network-risky but is never consulted by the server's inbound dispatch path.
