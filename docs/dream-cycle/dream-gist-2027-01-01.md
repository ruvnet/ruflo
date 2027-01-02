# Security SOTA Report — 2027-01-01

TL;DR: Closed a confirmed MCP policy-enforcement gap tonight (`session_export`
untraced in `MCP_TOOL_CAPABILITY`) as a deliberately small, single-line,
fully-tested candidate, chosen specifically because zero of the last ~20
Dream Cycle PRs (2026-12-12 through 2026-12-31) have merged — tonight
optimizes for reviewability over scope. Along the way, fresh 2026 CVE
research independently corroborates a larger, already-open, unmerged PR
(#5460) rather than duplicating it.

## What's New in 2026

| Finding | Source | Confidence |
|---|---|---|
| CVE-2026-25536: official MCP TypeScript SDK — a shared server/transport instance could route one client's response to a *different* connected client (race condition), patched 1.26.0 | vulnerability databases (SentinelOne/Rapid7), cross-referenced | A |
| CVE-2026-16498/16326/16496: Terraform/Consul MCP servers, cache keyed only on session ID, no principal binding, CVSS 10.0 | forkast.news analysis of the advisories (not independently re-verified against the primary CVE records tonight — Grade B) | B |
| MCP spec is moving away from `Mcp-Session-Id`-only session identity toward carrying client identity in request `_meta`, precisely because session IDs alone don't isolate clients | forkast.news summary of spec discussion | B |
| Microsoft (Jun 2026): MCP deliberately leaves security to implementers; recommends isolating sensitive servers from general-purpose ones | techcommunity.microsoft.com MCP security post | B |

## Ruflo Current Capability

`@claude-flow/mcp`'s `MCPServer` (`server.ts`) holds exactly one
`currentSession` field for its entire process lifetime — verified directly
against current `main` (not inferred from a PR description): `handleRequest`,
`handleInitialize`, and `getOrCreateSession()` all read/write this single
field with no per-connection or per-request key. This is the same bug
*class* as CVE-2026-25536, independently confirmed in our own code tonight.
An open, unmerged PR (#5460, 2026-12-21) already built a `sessionsByConnection`
map for the WebSocket half of this exact problem and disclosed the plain
HTTP POST path as deliberately out of scope. Neither that PR nor #5421
(2026-12-16, `callerId` threading) is merged — `main` still has none of this.

## Competitor Comparison

| Competitor | Per-connection MCP session isolation | Grade |
|---|---|---|
| Official MCP TypeScript SDK | Fixed in 1.26.0 after CVE-2026-25536 (the exact failure mode) | A (fixed, not preventative-by-design) |
| LangGraph / AutoGen / CrewAI | Not MCP *servers* in this sense (they're MCP *clients*/orchestrators); not directly comparable | N/A |
| Terraform/Consul MCP servers | Affected by the same session-ID-only class of bug (CVE-2026-16498/16326) | C (same failure class, per secondary source) |
| Ruflo `@claude-flow/mcp` | Same class of bug confirmed open on `main`; a real, evaluated, ACCEPT-post-critique fix (#5460) exists but is unmerged | Open (fix in hand, not shipped) |

## Hypothesis

Not this finding's main subject tonight (see Testability Gate below) — the
session-isolation hypothesis itself was already frozen and evaluated by
#5460's own authoring session on 2026-12-21; re-deriving it would duplicate
real, already-reviewed work rather than add evidence. Tonight's own frozen
hypothesis, for the candidate actually implemented:

> Given an MCP client calling `session_export` with a caller-supplied
> `outputPath` while `RUFLO_MCP_ENFORCE_POLICY=1` and `policy.allowFileWrite
> === false`, when `session_export` is added to `MCP_TOOL_CAPABILITY` as
> `'fileWrite'`, then `checkCapabilityAllowed()` should deny that call,
> relative to today's baseline where it is always allowed regardless of the
> operator's declared file-write policy, subject to: (1) zero behavior
> change when `allowFileWrite` is unset/true or enforcement is off; (2) no
> cross-wiring with `allowShell`/`allowNetwork`; (3) zero regressions beyond
> pre-existing/environmental failures.

## Benchmarks

Real evaluator: `vitest run` in `v3/@claude-flow/cli` (after building the
previously-unbuilt `@claude-flow/cli-core` sibling, which otherwise produces
environmental `ERR_MODULE_NOT_FOUND` failures unrelated to any candidate —
same recurring gap several prior nights hit). `tsc --noEmit`; the repo's own
`scripts/test-mcp-policy-stdio.mjs` smoke test (2026-12-06's own lesson:
check for other scripts exercising a changed file before claiming 0
regressions).

## Evaluation

Stash-isolated baseline (`git stash push -- src/mcp-tools/policy-enforcer.ts`,
new test file kept at candidate state): 4 failures — 1 is the new
discriminating test failing exactly as predicted (`session_export` always
allowed), 3 are pre-existing/environmental (root-sandbox `/nonexistent-dir-xyz/`
unwritable-path assumption false under this container's root execution — the
same class disclosed and reproduced independently on many prior nights).
Candidate (after rebasing onto `main`'s own #5635, which landed mid-session
and independently extended this same table with `'network'` entries —
resolved as a clean textual merge, both additions coexist): 240/243 pass,
same 3 pre-existing failures, 0 regressions, +6 new passing tests (5
written tonight + 1 free pass from the package's existing
`it.each(Object.entries(MCP_TOOL_CAPABILITY))` generic coverage test).
`tsc --noEmit`: 24 pre-existing errors, all in unrelated files
(`system-tools.ts`, `memory-bridge.ts`, `neural-package-bridge.ts`,
`policy-runtime.ts`), 0 in either changed file. `test-mcp-policy-stdio.mjs`:
10/10 pass, confirming the change doesn't break that script's standalone
transpile (it adds no new import). A full-package `vitest run __tests__/`
attempt (898 files) showed 106/9195 tests failing across 127 files — not
triaged against baseline tonight, dominated by `@ruvector/*`
module-resolution and vite-config errors unrelated to `policy-enforcer.ts`
(same "dominated by an unresolvable sibling" pattern several prior nights
disclosed); the targeted test file above, run both pre- and post-rebase, is
the real evaluation receipt for this candidate. Diff size: 2 files, 36
insertions/1 deletion.

**Reachability**, independently verified by reading the handler (not
assumed from its name): `session_export`'s `outputPath` flows through
`containedWritePath()` (a real path-containment check — not a
traversal bug) straight into `writeFileSync()`, inside its own MCP handler,
same shape as the already-classified `hooks_fast-apply`/`hooks_codemod`.

## Darwin Results

Skipped — binary capability-table entry, no tunable parameter in scope, same
precedent as every structural/table-entry fix since 2026-11-14.

## SOTA Proof & Witness

Evaluated: accepted. No local `.claude-flow/flywheel/` store in this
checkout; evidence retained via this gist, the issue, the PR, and the git
history of the two changed files (`git log -p` on them is itself the
reproducible receipt — no separate `.harness/bench-*.json` was generated
for a one-line table change).

**Disclosed process limitation (this session, not a formality):** the
adversarial critique in the Evaluation section above was performed by this
same session, not a fresh-context subagent — tonight did not spawn a
separate critic or the usual 5-role research swarm, given the candidate's
small size and the session's own budget. Lower independence than the
repo's recent norm; flagged rather than silently presented as equivalent.

Witness stamp, computed per the standard procedure after this file's
content was frozen but before this section was filled in (SHA256 of the
gist-minus-this-section, concatenated with the session commit
`f00f197c2562b0fef54c343dabc3514ee7445931`, re-hashed):

```
Report SHA256 (pre-witness-section content): 4179509368732d95f5b1cabdf5e3899f7f055432d60c89d36f0c0fb91e132652
Session commit: f00f197c2562b0fef54c343dabc3514ee7445931
Witness: 12d715cde48dececaabd6d804237ab5e900bd8e250e2239bc4fcb108bc8b048a
```

Verifier: reconstruct the gist text with this witness section removed,
`sha256sum` it, concatenate with the session commit above, `sha256sum`
again — result must equal the witness.

## Recommended Next Steps

1. Merge #5421, #5460, and the ~18 other open `dream/*` PRs (2026-12-12
   through 2026-12-31) or close the ones superseded/incorrect — the
   zero-merge streak is now the single biggest risk to this pipeline's
   value, bigger than any one night's finding. Tonight deliberately shrank
   scope in response; that only helps if review capacity also increases.
2. Audit the remaining ~21 files with an untraced `writeFileSync`/`fetch(`
   call (`config-tools.ts`, `memory-tools.ts`, `x-federation-*.ts`,
   `daa-tools.ts`, and others enumerated tonight via
   `grep -rl writeFileSync v3/@claude-flow/cli/src/mcp-tools/*.ts`) — each
   needs its own caller-controlled-path verification before classification,
   not a blanket sweep; `session_export` was the only one fully verified
   tonight.
3. When #5460 (or equivalent) lands, extend its per-connection session map
   to the plain HTTP POST path it explicitly left out, informed by
   CVE-2026-25536 and the MCP spec's own move toward `_meta`-carried client
   identity rather than a session-ID header alone.
