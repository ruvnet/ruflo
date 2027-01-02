/**
 * MCP Governance Policy Enforcer (opt-in).
 *
 * `.harness/mcp-policy.json` declares governance intent (defaultDeny,
 * auditLog, maxToolCallsPerTurn, dangerousPatterns, ...) for the claude-flow
 * MCP server, but until now nothing in the running server (mcp-server.ts)
 * ever read it: `harness mcp-scan` grades the file's *posture* offline, the
 * live `tools/call` dispatch never consulted it. Any connected MCP client
 * could call every registered tool with no audit trail and no call budget.
 *
 * This module wires the policy fields that are actually in this server's
 * jurisdiction:
 *   - `auditLog`: append a JSONL record for every `tools/call`.
 *   - `maxToolCallsPerTurn`: bound calls per MCP *session* (one stdio
 *     process lifetime), deny once exceeded.
 *   - `allowShell` / `allowNetwork` / `allowFileWrite` (dream-cycle
 *     2026-11-26, extended 2026-12-01): deny a call when the tool is listed
 *     in `MCP_TOOL_CAPABILITY` below — proven, by independent research
 *     passes that traced the call chain file:line, to perform that
 *     capability directly inside its own MCP handler — and the
 *     corresponding flag is explicitly `false`. Earlier revisions of this
 *     module claimed these three fields describe only the native-Claude-
 *     Code-tool layer (Bash/Write/Edit/WebFetch) and were "intentionally
 *     left unenforced" here on that basis; that premise was false
 *     (`terminal_execute` runs `execSync` on caller-supplied input,
 *     `http_fetch` performs raw outbound HTTP(S), `hooks_fast-apply` and
 *     `hooks_codemod` write files directly — all inside this MCP server's
 *     own tool surface, not Claude Code's). 2026-11-26's own follow-up
 *     disclosed, without auditing, a wider list of untraced candidates
 *     (`github_*`, `browser_*`, several more `fetch(`/`writeFileSync`
 *     call sites) — confirmed still fully open as of 2026-11-30's scan.
 *     2026-12-01 traced exactly one of those: all five `github_*` tools
 *     (`github-tools.ts`) route through this file's own `run()`/`runArgv()`
 *     helpers, which call `execSync`/`execFileSync` on `gh`/`git` — the
 *     same directly-inside-the-handler shell capability `terminal_execute`
 *     already covers, not a different kind of risk. Added as `'shell'`.
 *     2026-12-02 traced the next disclosed item: 22 of the 23 `browser_*`
 *     handlers in `browser-tools.ts`, plus `browser_act` in
 *     `browser-intent-tools.ts` (23 tools total), call `execBrowserCommand()`,
 *     which runs `execFileSync` against the `agent-browser` CLI directly
 *     inside its own MCP handler — same shape, added as `'shell'`.
 *     `browser_session-list` was independently caught (adversarial critique)
 *     as the one `browser-tools.ts` handler that does NOT shell out (it only
 *     reads an in-memory Map) and was deliberately excluded. The remaining
 *     `fetch(`/`writeFileSync` sites, `runArgv()`'s callers for
 *     argv-injection, and `browser_act`'s own separate LLM-provider network
 *     egress (not gated by this `'shell'`-only classification) are still
 *     untraced/unaddressed and not implied safe by omission. A tool not in
 *     `MCP_TOOL_CAPABILITY` is unaffected by these three flags, same as
 *     before.
 *
 * Fully opt-in via `RUFLO_MCP_ENFORCE_POLICY=1` (or `true`). Unset/false
 * means every function below is a no-op on the hot path — the pre-existing
 * `tools/call` behavior is unchanged.
 *
 * FAIL-CLOSED once enforcement is enabled (PR #3139 review round 1):
 * a missing/malformed policy file, or a failed mandatory audit-log write,
 * denies the call rather than silently degrading to unrestricted execution.
 * The whole point of opting in is a restriction that actually holds; an
 * enforcement flag that quietly falls back to "no restriction" on its own
 * misconfiguration defeats the feature. See `evaluateToolCall()`.
 *
 * Known scope limits (disclosed, not fixed here):
 *   - Wired into all three stdio `tools/call` dispatchers: the CLI fast
 *     path, the standalone MCP launcher, and MCPServerManager. The separate
 *     HTTP/websocket path (`startHttpServer()`, via `@claude-flow/mcp`)
 *     does not call this module and is unaffected even when this flag is set.
 *
 * `scanToolOutput` (dream-cycle 2026-12-06, ADR-131 Phase 2): `ToolOutputGuardrail`
 * (`@claude-flow/security`, ADR-131 Phase 1) shipped tested and importable
 * but with zero call sites in live MCP dispatch — confirmed by repo-wide
 * grep; the repo's own `docs/security/owasp-agents-2026-mapping.md` names
 * "integration into MCP dispatch (P2)... the next wave" for the ASI01
 * indirect-prompt-injection gap. This wires exactly that: when
 * `policy.scanToolOutput` is explicitly `true` (opt-in, same shape as
 * `allowShell`/`allowNetwork`/`allowFileWrite`), `scanToolOutput()` below
 * scans a tool call's stringified result before `MCPServerManager` returns
 * it to the caller, and applies the guardrail's own default per-severity
 * action (critical->reject, high->redact, medium->flag, low->allow). This
 * patch wires the existing class into live dispatch; it does not add or
 * tune detection patterns, and does not touch the memory-read (P3) or
 * swarm-payload (P4) paths named in ADR-131 — those remain open.
 *
 * `defaultDeny` (dream-cycle 2026-12-26): declared on `McpPolicy` and named
 * in the shipped `.harness/mcp-policy.json`'s own `rationale` ("ADR-022
 * default-deny posture") since this module's creation, but never read by
 * `checkCapabilityAllowed`/`evaluateToolCall` until now — an operator who
 * set `defaultDeny: true` while leaving `allowShell`/`allowNetwork`/
 * `allowFileWrite` unset got ALLOW by default for that capability, the
 * opposite of the field's documented intent. `checkCapabilityAllowed` now
 * denies an unset capability flag when `defaultDeny` is explicitly `true`;
 * an explicit `true`/`false` on the capability flag itself still always
 * wins. Purely additive: every existing policy (including the live
 * `.harness/mcp-policy.json`, where all three flags are already explicit
 * `false`) is byte-for-byte unaffected.
 *
 * Deliberately NOT wired here, same night (scope boundary, not an
 * oversight): `requireApprovalForDangerous`, `dangerousPatterns`, and
 * `approvedServers` are also declared on `McpPolicy` and equally unread by
 * live dispatch, but this call site has neither the data nor the design
 * decision needed to wire them honestly rather than cosmetically.
 * `dangerousPatterns`' shipped values (`"Bash\\(rm\\b"`, `"Bash\\(sudo\\b"`,
 * ...) are shaped to match Claude Code's own native tool-permission-pattern
 * syntax (`Bash(cmd)`); an MCP `toolName` here is never shaped like that
 * (it's `terminal_execute`, `github_pr_manage`, etc.) and `evaluateToolCall`
 * is never passed the raw tool-call arguments to match a pattern against —
 * matching `dangerousPatterns` against `toolName` would compile, pass tests,
 * and never fire, which is worse than leaving it disclosed. `approvedServers`
 * has no corresponding "which MCP server" value at either stdio call site
 * (`mcp-server.ts` lines ~1001/~1165) — this server dispatches its own
 * tools directly, it does not proxy to or select among multiple named
 * upstream servers in this path, so there is nothing in scope to compare
 * `approvedServers` against yet. `requireApprovalForDangerous` depends on
 * `dangerousPatterns` resolving first and inherits the same blocker. Wiring
 * any of the three for real needs a scoped design decision (what does
 * "dangerous" mean for an MCP tool call, and where does the raw argument
 * string come from) that is out of scope for tonight's single-conceptual-
 * change patch — flagged for a future night, not implied safe by omission.
 *
 * `maxToolCallsPerTurn` reset semantics (dream-cycle 2026-09-01, follow-up
 * to 2026-08-31 review round 1): despite the field's name, the original
 * implementation enforced a *session-lifetime cumulative* cap that never
 * reset — a long-lived stdio session could exhaust the budget under
 * entirely legitimate use and stay locked out until the MCP server process
 * restarted. Research that night (see the dream-cycle gist) found: (1) the
 * MCP spec only mandates "rate limit tool invocations" with zero mechanism
 * guidance, and its 2026-07-28 revision (SEP-2567) is actively removing the
 * session concept from the protocol entirely; (2) every framework/product
 * that gets this right (FastMCP's rate-limiting middleware, the PolicyLayer
 * MCP firewall, Cloudflare's public rate limiter) anchors the reset to
 * wall-clock time, not to a turn or session counter that never decays —
 * a turn-count reset is gameable by a chatty loop re-arming its own budget,
 * which wall-clock time is not. This module now enforces a *sliding
 * wall-clock window*: `maxToolCallsPerTurn` calls are allowed per rolling
 * `turnWindowMs` (default 60000) per session, keyed by call timestamp so
 * calls fall out of the window as time passes rather than accumulating
 * forever. `now` is an injectable parameter (defaults to `Date.now`) so
 * production callers need no change and tests stay fully deterministic via
 * `vi.useFakeTimers()`.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { GuardrailAction, InjectionSeverity } from '@claude-flow/security';

export interface McpPolicy {
  schema?: number;
  policyVersion?: number;
  harnessId?: string;
  /**
   * When explicitly `true`, an unset `allowShell`/`allowNetwork`/
   * `allowFileWrite` flag denies a tool in `MCP_TOOL_CAPABILITY` instead of
   * allowing it (see `checkCapabilityAllowed`, dream-cycle 2026-12-26). An
   * explicit `true`/`false` on the capability flag itself always wins either
   * way. Default `false`/undefined: unchanged from before this field was
   * wired — an unset capability flag allows, exactly as today.
   */
  defaultDeny?: boolean;
  auditLog?: boolean;
  /** Explicit destination; takes precedence over the environment and project default. */
  auditLogPath?: string;
  /** Maximum bytes per audit segment. Default 10 MiB; oversized records fail closed. */
  auditLogMaxBytes?: number;
  /** Rotated segments retained in addition to the active log. Default 5, maximum 100. */
  auditLogMaxFiles?: number;
  requireApprovalForDangerous?: boolean;
  /** Deny tools in `MCP_TOOL_CAPABILITY` whose capability is 'shell', when explicitly `false`. */
  allowShell?: boolean;
  /** Deny tools in `MCP_TOOL_CAPABILITY` whose capability is 'network', when explicitly `false`. */
  allowNetwork?: boolean;
  /** Deny tools in `MCP_TOOL_CAPABILITY` whose capability is 'fileWrite', when explicitly `false`. */
  allowFileWrite?: boolean;
  /**
   * When explicitly `true`, scan a tool call's result for indirect-prompt-
   * injection patterns via `ToolOutputGuardrail` (ADR-131 P2) before it is
   * returned to the caller. Default false/undefined — no scanning, no
   * behavior change. Unlike `allowShell`/`allowNetwork`/`allowFileWrite`
   * (which gate a named, traced subset of tools), this applies to every
   * tool's result, since any tool can return attacker-influenced content.
   */
  scanToolOutput?: boolean;
  toolTimeoutMs?: number;
  /**
   * Despite the name, this is a WALL-CLOCK rate limit, not a literal
   * conversational-turn counter — MCP has no protocol-level concept of a
   * "turn" to count against (confirmed: the spec is silent on it, and its
   * 2026-07-28 revision removes the session concept entirely). Enforced as
   * "at most this many calls in any rolling `turnWindowMs` window" per
   * session. Treat it, and document it to callers, as rate limiting.
   */
  maxToolCallsPerTurn?: number;
  /** Rolling window (ms) over which `maxToolCallsPerTurn` is counted. Default 60000. */
  turnWindowMs?: number;
  dangerousPatterns?: string[];
  approvedServers?: string[];
  [key: string]: unknown;
}

export function isPolicyEnforcementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.RUFLO_MCP_ENFORCE_POLICY;
  return v === '1' || (v ?? '').toLowerCase() === 'true';
}

export function loadMcpPolicy(
  policyPath: string = path.join(process.cwd(), '.harness', 'mcp-policy.json'),
): McpPolicy | null {
  try {
    const raw = fs.readFileSync(policyPath, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    return parsed as McpPolicy;
  } catch {
    return null;
  }
}

const DEFAULT_TURN_WINDOW_MS = 60_000;

interface SessionState {
  /** Timestamps (ms) of calls still believed to be within the current sliding window. */
  callTimes: number[];
}

const sessionState = new Map<string, SessionState>();

/** Test-only: clear per-session call state between test cases. */
export function resetPolicyEnforcerState(): void {
  sessionState.clear();
}

export interface PolicyCheckResult {
  allowed: boolean;
  reason?: string;
}

export type McpToolCapability = 'shell' | 'network' | 'fileWrite';

/**
 * Tool name -> capability it is proven, by file:line call-chain tracing, to
 * exercise directly inside its own MCP handler: `terminal_execute`
 * (`execSync` on caller-supplied input, dream-cycle 2026-11-26), `http_fetch`
 * (raw outbound HTTP/S, 2026-11-26), `hooks_fast-apply`/`hooks_codemod`
 * (direct `writeFileSync`, 2026-11-26), the five `github_*` tools
 * (`github_repo_analyze`/`github_pr_manage`/`github_issue_track`/
 * `github_workflow`/`github_metrics`, 2026-12-01) — every one of them calls
 * `github-tools.ts`'s own `run()` (`execSync`) or `runArgv()`/`runArgvResult()`
 * (`execFileSync`) to shell out to `gh`/`git` — and, since 2026-12-02, 28
 * `browser_*` tools. 23 of them (22 of the 23 handlers in `browser-tools.ts` —
 * all but `browser_session-list`, which has zero shell capability — plus
 * `browser_act` in `browser-intent-tools.ts`) route through
 * `browser-tools.ts`'s own `execBrowserCommand()`. The other 5 are the
 * handlers in `browser-session-tools.ts`, which run commands through that
 * file's own `shell()`/`ruvector()` helpers (`execFile`):
 * `browser_session_record` (`agent-browser open <url>` plus the `ruvector`
 * CLI), `browser_session_end` and `browser_session_replay` (the `ruvector`
 * CLI), and `browser_template_apply`/`browser_cookie_use`
 * (`npx @claude-flow/cli memory retrieve`). `execBrowserCommand()` runs
 * `execFileSync` against the `agent-browser` CLI (global path or npx
 * fallback) — the same directly-inside-the-handler shell capability
 * `terminal_execute` and the `github_*` tools already cover, not a different
 * kind of risk (confirmed: the argv is never built with `shell:true` and
 * goes through `execBrowserCommand`'s own argv-validation, so this is a
 * missing-classification/policy-bypass finding, not a separate argv-
 * injection vulnerability). `browser_session-list` is deliberately NOT in
 * this table — its handler only reads an in-memory `browserSessions` Map
 * (`browser-tools.ts`, "Session Management" section), zero shell capability,
 * confirmed by an independent adversarial critique that caught an
 * over-classification in this same candidate before it was committed.
 * `browser_act` is classified `'shell'` for its traced `execBrowserCommand`
 * path, but ALSO drives real outbound network egress to an LLM provider via
 * its own loopback proxy (`startLocalLLMProxy` in `browser-intent-tools.ts`)
 * that `allowNetwork: false` does not gate — disclosed, not fixed here, to
 * avoid scope creep on a single-conceptual-change patch.
 *
 * 2026-12-05 traced the next disclosed class: direct outbound `fetch()` inside
 * an MCP handler. `seraphina_guidance` (three calls in
 * `seraphina-tools.ts:29/38/62`, reached from its handler via
 * `askSeraphina()`); the eight `x_federation_*` tools
 * (`x-federation-tools.ts:21` `gatewayRpc()`, invoked by every handler);
 * `x_federation_join` (`x-federation-join.ts:133`);
 * `agent_execute` (`agent-execute-core.ts:272/403/493`, via
 * `executeAgentTask()`); `workflow_execute` (`workflow-tools.ts:517`, which
 * calls `executeAgentTask()` for task steps); and eight `managed_agent_*`
 * tools (`managed-agent-tools.ts:68` `maRequest()`, invoked by each handler)
 * are now classified `'network'`. `managed_agent_capabilities` and
 * `managed_agent_learning` are deliberately NOT classified — their handlers
 * read local state and the local learning store and issue no request.
 * `workflow_execute` also persists workflow state; the table records one
 * capability per tool, so this closes the traced egress gap without claiming
 * file-write coverage. The separate `browser_act` LLM-proxy egress above
 * remains unaddressed.
 *
 * This is deliberately the narrow, traced subset, not every tool the broader
 * 2026-11-26 scan also turned up (several more `fetch(`/`writeFileSync` call
 * sites, and `runArgv()`'s callers for argv-injection) — those remain a
 * disclosed, not-yet-audited follow-up, not implied safe by omission from
 * this table.
 */
export const MCP_TOOL_CAPABILITY: Readonly<Record<string, McpToolCapability>> = Object.freeze({
  terminal_execute: 'shell',
  http_fetch: 'network',
  seraphina_guidance: 'network',
  x_federation_sync: 'network',
  x_federation_roster: 'network',
  x_federation_claims: 'network',
  x_federation_registry: 'network',
  x_federation_publish: 'network',
  x_federation_invite_mint: 'network',
  x_federation_invite_revoke: 'network',
  x_federation_admit: 'network',
  x_federation_join: 'network',
  agent_execute: 'network',
  workflow_execute: 'network',
  managed_agent_create: 'network',
  managed_agent_prompt: 'network',
  managed_agent_status: 'network',
  managed_agent_events: 'network',
  managed_agent_list: 'network',
  managed_agent_interrupt: 'network',
  managed_agent_terminate: 'network',
  managed_agent_control: 'network',
  'hooks_fast-apply': 'fileWrite',
  hooks_codemod: 'fileWrite',
  github_repo_analyze: 'shell',
  github_pr_manage: 'shell',
  github_issue_track: 'shell',
  github_workflow: 'shell',
  github_metrics: 'shell',
  browser_open: 'shell',
  browser_close: 'shell',
  browser_click: 'shell',
  browser_type: 'shell',
  browser_fill: 'shell',
  browser_select: 'shell',
  browser_check: 'shell',
  browser_uncheck: 'shell',
  browser_hover: 'shell',
  browser_press: 'shell',
  browser_scroll: 'shell',
  browser_eval: 'shell',
  'browser_get-text': 'shell',
  'browser_get-value': 'shell',
  'browser_get-url': 'shell',
  'browser_get-title': 'shell',
  browser_screenshot: 'shell',
  browser_snapshot: 'shell',
  browser_wait: 'shell',
  browser_back: 'shell',
  browser_forward: 'shell',
  browser_reload: 'shell',
  browser_act: 'shell',
  browser_session_record: 'shell',
  browser_session_end: 'shell',
  browser_session_replay: 'shell',
  browser_template_apply: 'shell',
  browser_cookie_use: 'shell',
});

const CAPABILITY_POLICY_FIELD: Readonly<Record<McpToolCapability, 'allowShell' | 'allowNetwork' | 'allowFileWrite'>> =
  Object.freeze({
    shell: 'allowShell',
    network: 'allowNetwork',
    fileWrite: 'allowFileWrite',
  });

/**
 * Denies a call when `toolName` is in `MCP_TOOL_CAPABILITY` AND either the
 * matching `allow*` flag is explicitly `false`, or the flag is left
 * `undefined` while `policy.defaultDeny` is explicitly `true` (dream-cycle
 * 2026-12-26 — `defaultDeny` was declared on `McpPolicy` and documented as
 * "ADR-022 default-deny posture" since this module's creation but never
 * read anywhere: an operator who set `defaultDeny: true` while leaving one
 * of the three capability flags unset silently got ALLOW for that
 * capability, the opposite of what the field's own name and the shipped
 * `.harness/mcp-policy.json`'s own `rationale` promise). An explicit
 * `true` on the capability flag always allows regardless of `defaultDeny`.
 * A tool outside the table is unaffected either way — this still does not
 * invent a new default-deny posture for the rest of the ~300-tool surface,
 * only for the named subset `MCP_TOOL_CAPABILITY` already tracks.
 */
export function checkCapabilityAllowed(policy: McpPolicy, toolName: string): PolicyCheckResult {
  const capability = MCP_TOOL_CAPABILITY[toolName];
  if (!capability) return { allowed: true };
  const field = CAPABILITY_POLICY_FIELD[capability];
  const flag = policy[field];
  if (flag === true) return { allowed: true };
  if (flag === false) {
    return {
      allowed: false,
      reason: `policy.${field} is false and '${toolName}' performs direct ${capability} access`,
    };
  }
  if (policy.defaultDeny === true) {
    return {
      allowed: false,
      reason: `policy.defaultDeny is true and policy.${field} is unset, and '${toolName}' performs direct ${capability} access`,
    };
  }
  return { allowed: true };
}

export interface OutputScanResult {
  /** Content to return to the caller: unchanged, redacted, or empty (on reject). */
  content: string;
  /** The guardrail action actually applied. */
  action: GuardrailAction;
  /** Highest injection severity found; `'none'` if the content was clean. */
  highest: InjectionSeverity | 'none';
}

/**
 * ADR-131 Phase 2: scans a tool call's result content for indirect-prompt-
 * injection patterns (instruction-override, role-hijack, exfiltration,
 * embedded chat-template frames, etc.) before it is returned to the caller,
 * when `policy.scanToolOutput` is explicitly `true`. Returns `null` when
 * disabled, so callers can treat `null` as "do nothing differently" and
 * fall through to the pre-existing unscanned behavior.
 *
 * Reuses `ToolOutputGuardrail`'s own default per-severity policy
 * (low->allow, medium->flag, high->redact, critical->reject) — this wires
 * the existing, already-tested class into live dispatch; it does not add
 * or tune detection patterns.
 *
 * Imports `@claude-flow/security` dynamically, inside the function, rather
 * than as a static top-of-file import: `test-mcp-policy-stdio.mjs` ships
 * this file as a standalone `ts.transpileModule()` output with no
 * `node_modules` in its sandbox, on the (previously true) assumption that
 * `policy-enforcer.ts` has zero external package dependencies. A static
 * import breaks that smoke test even though it never sets
 * `scanToolOutput: true`, since ESM resolves static imports eagerly at
 * module load. The dynamic import only resolves when a caller actually
 * opts in, which the real shipped package (where `@claude-flow/security`
 * is a genuine declared dependency) always satisfies.
 */
export async function scanToolOutput(policy: McpPolicy, content: string): Promise<OutputScanResult | null> {
  if (policy.scanToolOutput !== true) return null;
  const { createToolOutputGuardrail } = await import('@claude-flow/security');
  const { content: outgoing, result, action } = createToolOutputGuardrail().scanAndEnforce(content);
  return { content: outgoing, action, highest: result.highest };
}

/**
 * Checks (and, if allowed, records) a tool call against
 * `policy.maxToolCallsPerTurn`, counted over a sliding window of
 * `policy.turnWindowMs` (default 60000ms) rather than the session's whole
 * lifetime. Calls older than the window are pruned before comparing count
 * to limit, so a session that pauses gets its budget back rather than
 * staying denied until the process restarts. `now` defaults to `Date.now`
 * for production callers; tests inject a controlled clock instead.
 */
export function checkAndRecordCall(
  policy: McpPolicy,
  sessionId: string,
  now: number = Date.now(),
): PolicyCheckResult {
  const limit = policy.maxToolCallsPerTurn;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    return { allowed: true };
  }
  const configuredWindow = policy.turnWindowMs;
  const windowMs =
    typeof configuredWindow === 'number' && Number.isFinite(configuredWindow) && configuredWindow > 0
      ? configuredWindow
      : DEFAULT_TURN_WINDOW_MS;

  const state = sessionState.get(sessionId) ?? { callTimes: [] };
  const cutoff = now - windowMs;
  state.callTimes = state.callTimes.filter((t) => t > cutoff);

  if (state.callTimes.length >= limit) {
    sessionState.set(sessionId, state);
    return {
      allowed: false,
      reason: `maxToolCallsPerTurn (${limit}) exceeded within the last ${windowMs}ms for this session`,
    };
  }
  state.callTimes.push(now);
  sessionState.set(sessionId, state);
  return { allowed: true };
}

export interface AuditLogEntry {
  timestamp: string;
  sessionId: string;
  toolName: string;
  allowed: boolean;
  reason?: string;
  projectPath?: string;
}

let auditLogPathOverride: string | null = null;

/** Test-only: redirect the audit log to a temp file instead of the default path. */
export function setAuditLogPathForTesting(p: string | null): void {
  auditLogPathOverride = p;
}

export function getAuditLogPath(options: Pick<McpPolicy, 'auditLogPath'> = {}): string {
  if (auditLogPathOverride !== null) return auditLogPathOverride;
  if (options.auditLogPath !== undefined &&
      (typeof options.auditLogPath !== 'string' || options.auditLogPath.trim().length === 0)) {
    throw new Error('auditLogPath must be a non-empty string');
  }
  // Precedence: explicit caller/policy destination, environment, project default.
  const configured = options.auditLogPath ?? process.env.RUFLO_MCP_AUDIT_LOG_PATH;
  return configured
    ? path.resolve(process.cwd(), configured)
    : path.join(process.cwd(), '.claude-flow', 'logs', 'mcp-audit.jsonl');
}

/**
 * Appends one JSONL audit record. Returns `true` if `policy.auditLog` is not
 * set (nothing was required) or the write succeeded; `false` only when
 * `auditLog` is required and the write itself failed (disk full, unwritable
 * path, etc). Never throws — the caller (`evaluateToolCall`) decides what a
 * failed *mandatory* write means for the call (fail-closed: deny it).
 */
export function appendAuditLog(policy: McpPolicy, entry: AuditLogEntry): boolean {
  if (!policy.auditLog) return true;
  try {
    const maxBytes = policy.auditLogMaxBytes ?? 10 * 1024 * 1024;
    const maxFiles = policy.auditLogMaxFiles ?? 5;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 ||
        !Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 100) return false;
    const line = `${JSON.stringify({ ...entry, projectPath: path.resolve(process.cwd()) })}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (bytes > maxBytes) return false;

    const logPath = getAuditLogPath(policy);
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    // All writers of a configured path serialize rotation AND append. On
    // contention (or a stale lock after a crash), deny rather than lose audit
    // evidence by racing a rename. Only the lock owner removes its lock.
    const lockPath = `${logPath}.lock`;
    const lock = fs.openSync(lockPath, 'wx', 0o600);
    try {
      let size = 0;
      try {
        const stat = fs.lstatSync(logPath);
        if (!stat.isFile()) throw new Error('Audit log is not a regular file');
        size = stat.size;
      }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (size + bytes > maxBytes) {
        // Validate the entire chain before moving or expiring any evidence.
        for (let index = 1; index <= maxFiles; index++) {
          try { if (!fs.lstatSync(`${logPath}.${index}`).isFile()) throw new Error('Audit segment is not a regular file'); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        for (let index = maxFiles; index >= 1; index--) {
          const source = index === 1 ? logPath : `${logPath}.${index - 1}`;
          const target = `${logPath}.${index}`;
          if (index === maxFiles) {
            try { fs.unlinkSync(target); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          }
          try { fs.renameSync(source, target); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
      }
      fs.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
      return true;
    } finally {
      fs.closeSync(lock);
      fs.unlinkSync(lockPath);
    }
  } catch {
    return false;
  }
}

/**
 * Single enforcement entry point for a `tools/call` dispatch. Combines, in
 * order: fail-closed on a missing/malformed policy, the `allowShell`/
 * `allowNetwork`/`allowFileWrite` capability check (`checkCapabilityAllowed`),
 * the per-session call budget, and fail-closed on a failed mandatory
 * audit-log write. A capability denial skips the budget check entirely —
 * it is not counted against `maxToolCallsPerTurn`. `policy` is the result
 * of `loadMcpPolicy()` — pass `null` straight through when it failed to
 * load, rather than re-deciding that here.
 */
export function evaluateToolCall(
  policy: McpPolicy | null,
  sessionId: string,
  toolName: string,
  now: number = Date.now(),
): PolicyCheckResult {
  if (policy === null) {
    return {
      allowed: false,
      reason: 'RUFLO_MCP_ENFORCE_POLICY is set but .harness/mcp-policy.json is missing or invalid — failing closed',
    };
  }

  const capability = checkCapabilityAllowed(policy, toolName);
  const budget = capability.allowed ? checkAndRecordCall(policy, sessionId, now) : capability;
  const auditOk = appendAuditLog(policy, {
    timestamp: new Date(now).toISOString(),
    sessionId,
    toolName,
    allowed: budget.allowed,
    reason: budget.reason,
  });

  if (!budget.allowed) return budget;
  if (!auditOk) {
    return {
      allowed: false,
      reason: 'audit log write failed and policy.auditLog is required — failing closed',
    };
  }
  return { allowed: true };
}
