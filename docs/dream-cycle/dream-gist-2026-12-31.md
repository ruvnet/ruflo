# Security SOTA Report — 2026-12-31

TL;DR: closed one of the ~9 remaining `allowNetwork`-gap `fetch()` sites
disclosed 2026-12-05/12-10 (the x.ruv.io federation family, 9 tools) — small,
additive, fully verified by direct file:line reads. The more important
finding tonight is structural, not a code diff: **0 of the last 19
dream-cycle PRs (2026-12-12 through 2026-12-30) have merged**, and at least
5 are now past the ledger's own 14-day staleness threshold with zero
reviewer follow-up. Research depth (2026 primary sources, competitor
framing) is preserved per STEP 0.6 v3.1; implementation was deliberately
kept to the smallest defensible unit given that backlog.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| IETF draft requires MCP server egress restrictions enforced at OS/container level, independent of app-level validation | `draft-mohiuddin-mcp-security-considerations-00` (IETF Internet-Draft, June 2026) | B (informational draft, not a ratified standard) |
| OWASP MCP Security Cheat Sheet: disable network access unless explicitly needed; never fetch LLM-supplied URLs without a strict allowlist | OWASP Cheat Sheet Series | A (official OWASP doc) |
| CSA "two-gate authorization": least *capability* (which tools are even exposed) must come before least *privilege* (what an exposed tool may do) | Cloud Security Alliance, Oct 2026 | B (vendor/industry research org, not peer-reviewed) |
| Azure MCP Server SSRF (CVE-2026-26118): inbound auth alone was insufficient; outbound allow-listing at the network layer was the actual fix | Secondary (InfoQ) summary of the CVE | B (not independently confirmed against NVD this session) |
| Allowlists keyed on tool *name* alone miss the full declared surface (notably downstream hosts) — the structural reason name-based allowlists miss rug-pulls | DZone, "Agentic Tool Calls: Least Privilege" | B (practitioner analysis, not a formal paper) |

## Ruflo Current Capability

`MCP_TOOL_CAPABILITY` (`v3/@claude-flow/cli/src/mcp-tools/policy-enforcer.ts`)
is exactly the "least capability" primitive CSA's Oct-2026 piece argues for:
a per-tool `shell`/`network`/`fileWrite` tag, enforced only when the
operator's policy explicitly sets `allowShell`/`allowNetwork`/
`allowFileWrite: false`. Built 2026-11-26, extended 2026-12-01 (5 `github_*`
shell tools) and 2026-12-02 (28 `browser_*` shell tools). It is additive and
fail-open-by-omission (a tool not in the table is unaffected) — the
opposite of a default-deny posture, deliberately: covering the ~300-tool
surface exhaustively was explicitly rejected as unsafe to do without
individual verification (see 2026-12-26's `defaultDeny` PR for the matching
discussion on the budget side of this same file).

What the model does **not** do, per this session's fresh research: scope by
*destination* (host/URL), only by *capability class*. A tool tagged
`'network'` is either fully allowed or fully denied network use — it cannot
be scoped to "only x.ruv.io," which is exactly the DZone critique's point.
Disclosed as a real limitation, not fixed tonight (a per-host allowlist is a
materially larger change than this candidate's scope).

## Competitor Comparison

| Framework | Per-tool capability tagging | Per-host egress scoping | Notes |
|---|---|---|---|
| LangGraph | None | None | No change since 2026-12-01's review |
| AutoGen | None | None | No change since 2026-12-01's review |
| CrewAI | None | None | No change since 2026-12-01's review |
| OpenAI Agents SDK | `needsApproval` (human-in-loop), not a capability class | None | Closest adjacent mechanism, still a different primitive |
| Open-source MCP gateways (mentioned in 2026 CSA/DZone pieces) | Some (gateway-level tool allowlists) | Emerging (a few vendor gateways now proxy egress) | Still external-proxy pattern, not an in-process per-tool tag like Ruflo's |

Reused framing from 2026-12-01/12-02 (0/4 frameworks ship this); the fresh
2026-12 sources above sharpen *why* this still matters (IETF draft naming
egress restriction explicitly, a real SSRF CVE motivating it) rather than
re-arguing the same point from scratch.

## Hypothesis

Given an MCP client calling one of the 9 x.ruv.io federation tools
(`x_federation_sync`/`roster`/`claims`/`registry`/`publish`/`invite_mint`/
`invite_revoke`/`admit`/`join`) while `RUFLO_MCP_ENFORCE_POLICY=1` and the
operator's policy sets `allowNetwork: false`, when those 9 tools are added
to `MCP_TOOL_CAPABILITY` as `'network'`, then `checkCapabilityAllowed()` /
`evaluateToolCall()` should deny the call instead of silently allowing it
(today's baseline), subject to: (1) `allowNetwork` left `undefined`/`true`
is byte-identical to today; (2) no cross-wire with `allowShell`/
`allowFileWrite`; (3) the 6 sibling `x-federation-channels.ts` tools (local
JSON store, zero network — individually verified, not assumed from the
`x_federation_` name prefix) stay unaffected; (4) zero regressions in the
existing suite.

## Benchmarks

Real evaluator: `vitest run` + `tsc --noEmit` in `v3/@claude-flow/cli`
(package test runner, not a synthetic harness — this is a unit-test-graded
security-policy fix, not an ML/latency benchmark).

## Evaluation

Stash-isolated baseline (`git stash` on the 2 changed files, test additions
excluded from the stash by construction since they're in the same files —
verified separately below): 150 passed / 4 failed of 154 (same 4
pre-existing root-sandbox-unwritable-path / missing `@claude-flow/cli-core`
dist failures the ledger has logged since 2026-11-30). Candidate: 181
passed / 4 failed of 185 — same 4 pre-existing failures, byte-identical; all
31 new tests pass. `tsc --noEmit -p .`: 523 pre-existing errors both ways
(all `@claude-flow/cli-core` unbuilt-dist, same root cause logged
2026-12-02/12-26), 0 in either changed file. `mcp-scan.mjs --fail-on high`:
worst=medium (2 risky-bash-allow + 1 unpinned-deps, unrelated, repo-wide),
0 high — byte-identical class to every recent night.

## Darwin Results

Skipped. Binary table-membership classification, no tunable parameter —
same precedent as every `MCP_TOOL_CAPABILITY` extension since 2026-11-14.

## SOTA Proof & Witness

See Witness section below (computed after this file is final).

## Recommended Next Steps

1. **Review backlog is the dominant risk, not finding-production rate.**
   0/19 of 2026-12-12 through 2026-12-30's dream-cycle PRs have merged;
   `#5373`/`#5386`/`#5396`/`#5404`/`#5421` are >14 days open with
   `updated_at == created_at` (zero reviewer engagement) — the ledger's own
   STALE definition. Recommend a human batch-review pass (several of these
   are small, independently-evaluated, same-shape fixes) before the next
   security-DEEP night adds a 5th patch to this exact file family.
2. Trace the remaining disclosed `allowNetwork`-gap sites with the same
   file:line rigor used tonight: `seraphina_guidance` (1 tool), `agent_execute`
   / `workflow_execute` (2 tools), and `managed_agent_*` — corrected count
   is **8** tools (`control`/`create`/`prompt`/`status`/`events`/`list`/
   `interrupt`/`terminate`), not the "≥5" 2026-12-05 estimated; only
   `managed_agent_capabilities` (static) and `managed_agent_learning`
   (local RL, delegates elsewhere) are genuinely local.
3. `policy-enforcer.ts`'s own "Known scope limits" docstring is stale:
   it claims the HTTP/websocket path (`startHttpServer()`, via
   `@claude-flow/mcp`) "does not call this module and is unaffected" —
   false for `@claude-flow/cli`'s own `mcp start -t http|websocket`, which
   wraps every registered tool's handler with `evaluateToolCall()` /
   `scanToolOutput()` *before* registering it with `@claude-flow/mcp`'s
   `createMCPServer()` (confirmed via direct read of `mcp-server.ts` lines
   ~1159-1195). Separately, and more load-bearing: that wrapper derives its
   policy `sessionId` from `context?.sessionId || fallbackSessionId`, and
   until PR #5460 (2026-12-21, unmerged) lands, `@claude-flow/mcp`'s
   dispatch always passes one shared singleton `currentSession.id` — so
   every concurrent/sequential HTTP/WS client shares one policy-enforcement
   identity bucket (budget + audit) today, a downstream consumer of #5460's
   target bug that #5460 itself doesn't mention. Disclosed, not fixed
   tonight (a correct docstring fix and a session-identity fix are two
   different conceptual changes from tonight's table extension).
4. `x-federation-channels.ts`'s 6 tools write a local JSON store via
   `node:fs` (confirmed, zero network) — worth a `'fileWrite'` capability
   pass on a future night; not assessed for correctness beyond "not
   network" tonight.

## Witness

```
Session commit: ce6077c97f9b3160a3052bd91c1326f3ab3f52ec
Report SHA256:   81711ef5703a22d370c597cb0b2d30a5fb714752b01cad75e539473a39aeceae
Witness stamp:   d9692c01c678e8c1397614c18327b20898335f83b5e009fab5003c7b10494be7
Evaluation receipt: __tests__/mcp-policy-enforcer.test.ts (181/185 candidate, 150/154 baseline, stash-isolated)
```

Verifier: `sha256sum` the raw gist, concatenate with the session commit
above, `sha256sum` again — result must equal the witness stamp.
