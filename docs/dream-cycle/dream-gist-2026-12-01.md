# Security SOTA Report — 2026-12-01

TL;DR: In 2026, capability-scoped MCP tool-policy enforcement (deny a *specific* tool's shell/network/file-write capability, not the whole server) has become its own recognized class — OWASP's Agentic Top 10 (Dec 2025) split it out as ASI02/ASI05, and a real 2026 CVE (Docker MCP Gateway, CVSS 8.7) shows what happens when a gateway's own tool-call construction isn't trusted. Ruflo shipped a small version of this (`MCP_TOOL_CAPABILITY`) on 2026-11-26 for 4 tools, explicitly disclosing a wider untraced list. Tonight traces and closes one piece of that list: the 5 `github_*` MCP tools, which shell out to `gh`/`git` via `execSync`/`execFileSync` directly inside their own handlers — the same risk class `terminal_execute` already covers.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| MCP's July-2026 spec revision rebuilds authorization around OAuth 2.1/OIDC but still has no native per-tool capability model — left to servers/gateways | Wikipedia MCP article; dev.to protocol retrospective | B |
| CVE-2026-55887: Docker MCP Gateway — untrusted OCI labels spliced unvalidated into the `docker run` argv it builds (CWE-88 argument injection), CVSS 4.0 8.7, fixed 0.42.2 | ZDI-26-363, vulert, stack.watch (3-source corroborated, CVSS vector published) | A |
| CVE-2026-18905/77822: ContextForge MCP Gateway — DNS-rebinding SSRF in tool-invocation paths | mcp-cve-project tracker | B |
| CVE-2026-33252: MCP Go SDK — cross-site tool execution over HTTP transport, no origin check | CSA research note (2026-11-09) | B |
| OWASP Top 10 for Agentic Applications (Dec 2025) splits legacy "Excessive Agency" into ASI02 Tool Misuse / ASI05 Unexpected Code Execution — unscoped tool capability is now a named, first-class agentic risk | genai.owasp.org | A |
| Small OSS MCP firewalls (mcp-jail, mcp-firewall, mcp-writ, Cordum) converge on the same shape Ruflo shipped 11-26: per-tool allow/deny keyed to a declared capability, enforced at dispatch, JSONL-audited | respective GitHub repos; Cordum blog | B |
| AgentFence: shell-command *string* filtering is bypassable via metacharacters and explicitly "not a security boundary" — only binary-level allow/deny (what Ruflo's table does) holds | medium.com write-up | B |

No "None" row needed — this is an actively standardized area (OWASP) with live CVEs, not a solved-but-unpublished gap.

## Ruflo Current Capability

`v3/@claude-flow/cli/src/mcp-tools/policy-enforcer.ts`'s `MCP_TOOL_CAPABILITY` table (added 2026-11-26) denies a tool call when the tool is in the table AND its matching `allowShell`/`allowNetwork`/`allowFileWrite` policy flag is explicitly `false`, opt-in via `RUFLO_MCP_ENFORCE_POLICY=1`, fail-closed on a missing/malformed policy or a failed mandatory audit write. As of 2026-11-30's own scan, the table covered only 4 tools (`terminal_execute`, `http_fetch`, `hooks_fast-apply`, `hooks_codemod`) against a disclosed, wider, unaudited list: `github_*`, `browser_*`, ~9 more `fetch(` sites, ~22 more `writeFileSync` sites — "too large/judgment-heavy for a single night" twice (11-26, 11-30).

## Competitor Comparison

| Project | Capability-scoped tool deny? | Confidence | Note |
|---|---|---|---|
| LangGraph | Partial — `interrupt_on` human-approval per tool, developer-configured, no automatic enforcement | B | cogniwall dev.to writeup |
| AutoGen/AG2 | No — code exec via raw `subprocess.run()`, "High risk" absent Docker isolation | C | serenitiesai 2026 survey |
| CrewAI | No — tools granted all-or-nothing per agent, no runtime permission check | B | same survey |
| OpenAI Agents/Assistants SDK | Not found this pass — genuinely unconfirmed, not reported "none exists" | C | — |
| mcp-jail / mcp-firewall / mcp-writ (OSS) | Yes — declarative per-tool allow/deny/ask + sandboxing, closest prior art to Ruflo's table | B | respective repos |
| Docker MCP Gateway | Had a real *failure* of exactly this class (argument injection past its own boundary) | A | CVE-2026-55887 |

Ruflo's table is architecturally closer to the small OSS MCP firewalls than to any of the 3 agent frameworks reviewed, which mostly leave this to the developer.

## Hypothesis

Given the 5 `github_*` MCP tools (`github_repo_analyze`/`github_pr_manage`/`github_issue_track`/`github_workflow`/`github_metrics` in `github-tools.ts`), each of which routes through that file's own `run()` (`execSync`) or `runArgv()`/`runArgvResult()` (`execFileSync`) helpers to shell out to `gh`/`git` directly inside its own MCP handler,

when all 5 are added to `MCP_TOOL_CAPABILITY` as `'shell'`,

then `checkCapabilityAllowed()` should deny each of them exactly when `policy.allowShell === false` (matching `terminal_execute`'s existing behavior), and leave every other tool and every other policy field byte-identical,

subject to: zero regression to existing tests, deterministic output for fixed inputs, and a tool outside the table (or a flag left `undefined`) remains unaffected.

Frozen before evaluation; not modified after.

## Benchmarks

Not applicable in the benchmark-corpus sense — this is a binary table-membership correctness fix (same shape as every `MCP_TOOL_CAPABILITY`-adjacent fix since 11-14), not a continuously-tunable parameter. Evaluated via stash-isolated discriminating unit tests instead (below), consistent with precedent for this fix shape (11-23, 11-28).

## Evaluation

**evaluated: accepted.** Vitest 4.1.8, `@claude-flow/cli`. 11 new tests (10 discriminating via `it.each` over the 5 tool names × {deny-when-false, allow-when-undefined}, 1 control for cross-wiring) in `__tests__/mcp-policy-enforcer.test.ts`. A pre-existing generic `it.each(Object.entries(MCP_TOOL_CAPABILITY))` test (from 11-26) also auto-extends to cover the 5 new entries for free (+5 passing cases). Stash-isolated baseline: 43 tests, 40 pass/3 fail (the new github_* test cases don't exist pre-fix — the table lookup returns nothing to deny). Candidate: 59 tests, 56 pass/3 fail — same 3 failures by name both ways (root-sandbox makes `/nonexistent-dir-xyz/` unexpectedly writable, a pre-existing environmental issue unrelated to this diff, documented since 2026-11-26). `tsc --noEmit`: 540 pre-existing errors (unbuilt sibling packages) byte-identical both ways (`diff` reports IDENTICAL), 0 in either changed file. Total diff: 63 lines across 2 files, well under the 300-line/one-conceptual-change target.

Independent adversarial critique (fresh-context subagent, own `git stash`/pop reproduction, own file:line read of all 5 handlers, own `tsc` diff): **CONFIRMED, no blocking issues.** It independently traced every one of the 15 `run()`/`runArgv()`/`runArgvResult()` call sites inside the 5 handlers back to a real `gh`/`git` invocation (none stubbed/store-only), confirmed `checkCapabilityAllowed()`'s logic can only ever newly *deny* (never newly permit) as entries are added, and confirmed `'shell'` is the correct capability for all 5 (no non-shell code path inside any of them that `allowShell:false` would wrongly block). One accuracy correction accepted: the new tests are purely additive (don't exist pre-fix) rather than a literal red→green flip on an existing test — functionally equivalent evidence, corrected wording in the issue.

## Darwin Results

Skipped — binary table-membership fix with no continuous tunable parameter, consistent with every such fix on this repo since 2026-11-14 (11-14, 11-23, 11-24, 11-25, 11-26, 11-27 reject, 11-28).

## SOTA Proof & Witness

```
Session commit:          fa4efccb0672f1da431a67ec9202544901eda97a
Gist SHA-256 (pre-witness): e023edd018f9fd2be3519c83d822882a62b1df610a07daac045afd8b9894b8fa
Witness stamp:              bc9b083b2ab227b49d490225a90fe59461846c8920f0647c6ff6b1009cc1b262
```

Verifier procedure: fetch this file at the pre-witness commit (the commit immediately before this Witness section was added), compute its SHA-256, concatenate with the session commit above, SHA-256 again — the result must equal the witness stamp.

Evaluation receipt identity: `v3/@claude-flow/cli/__tests__/mcp-policy-enforcer.test.ts` stash-isolated run (43→59 tests, 3 pre-existing env failures byte-identical both ways) + `tsc --noEmit` byte-identical 540-error diff, both reproduced independently by a fresh-context adversarial critic (verdict: CONFIRMED, no blocking issues).

Flywheel evidence identity: no `.claude-flow/flywheel/` store exists in this checkout (consistent with every prior Dream Cycle night) — evidence recorded inline in the linked issue instead (OBSERVATION/MEASUREMENT/INFERENCE/DECISION).

Darwin lineage identity: n/a — Darwin skipped (binary table-membership fix, no tunable parameter).

## Recommended Next Steps

1. Audit `browser_*` tools for the same traced shell/network capability shape — the next cleanest-scoped piece of the 11-26/11-30 disclosed follow-up (candidate #2 tonight, score 3.55).
2. Audit `runArgv`'s own callers across the MCP tool surface for CVE-2026-55887-style argument injection — do any Ruflo MCP handlers splice untrusted external data (labels, webhook fields) into an argv array without the same validation `github-tools.ts`'s `toPositiveInt`/`LABEL_RE`/`sanitizeLabels` already apply? Genuinely novel for Ruflo — nothing in the ledger has checked argv-construction integrity itself (candidate #3 tonight, score 3.55, prioritize over #2).
3. The remaining ~9 `fetch(` and ~22 `writeFileSync` call sites from the original 11-26 scan are still fully untraced — a future night should scope a specific subset (file-by-file, not "all of them") rather than attempt the whole list at once, which is what made it too large for a single night twice already.

**Human review requested. Not merged. Not self-promoted.**
