/**
 * V3 CLI MCP Client
 *
 * Thin wrapper for calling MCP tools from CLI commands.
 * Implements ADR-005: MCP-First API Design - CLI as thin wrapper around MCP tools
 *
 * This provides a simple interface for CLI commands to call MCP tools without
 * containing hardcoded business logic. All business logic lives in MCP tool handlers.
 */

import type { MCPTool } from './mcp-tools/types.js';

// Import MCP tool handlers from local package
import { agentTools } from './mcp-tools/agent-tools.js';
import { swarmTools } from './mcp-tools/swarm-tools.js';
import { memoryTools } from './mcp-tools/memory-tools.js';
import { configTools } from './mcp-tools/config-tools.js';
import { hooksTools } from './mcp-tools/hooks-tools.js';
import { fastApplyTools } from './mcp-tools/fast-apply-tools.js';
import { taskTools } from './mcp-tools/task-tools.js';
import { sessionTools } from './mcp-tools/session-tools.js';
import { hiveMindTools } from './mcp-tools/hive-mind-tools.js';
import { workflowTools } from './mcp-tools/workflow-tools.js';
import { analyzeTools } from './mcp-tools/analyze-tools.js';
import { progressTools } from './mcp-tools/progress-tools.js';
import { embeddingsTools } from './mcp-tools/embeddings-tools.js';
import { claimsTools } from './mcp-tools/claims-tools.js';
import { policyTools } from './mcp-tools/policy-tools.js';
import { authorizeMcpTool, classifyMcpTool } from './services/policy-runtime.js';
import { securityTools } from './mcp-tools/security-tools.js';
import { transferTools } from './mcp-tools/transfer-tools.js';
// V2 Compatibility tools
import { systemTools } from './mcp-tools/system-tools.js';
import { terminalTools } from './mcp-tools/terminal-tools.js';
import { neuralTools } from './mcp-tools/neural-tools.js';
import { performanceTools } from './mcp-tools/performance-tools.js';
import { githubTools } from './mcp-tools/github-tools.js';
import { daaTools } from './mcp-tools/daa-tools.js';
import { coordinationTools } from './mcp-tools/coordination-tools.js';
// ruRE Phase 1 (plugins/ruflo-rure ADR-0001/0002) — JS/Electron static
// analysis. Always registered: pure-TS, no native engine dependency.
import { rureTools } from './mcp-tools/rure-tools.js';
import { browserTools } from './mcp-tools/browser-tools.js';
import { browserSessionTools } from './mcp-tools/browser-session-tools.js';
// ADR-175 — page-agent natural-language intent layer (browser_act). Always
// registered; degrades to {degraded:true} at call time when page-agent or an
// OpenAI-compatible LLM provider isn't available.
import { browserIntentTools } from './mcp-tools/browser-intent-tools.js';
import { execFileSync } from 'node:child_process';
// Phase 6: AgentDB v3 controller tools
import { agentdbTools } from './mcp-tools/agentdb-tools.js';
// RuVector WASM tools
import { ruvllmWasmTools } from './mcp-tools/ruvllm-tools.js';
import { wasmAgentTools } from './mcp-tools/wasm-agent-tools.js';
// ADR-115: Anthropic Claude Managed Agents — a cloud agent runtime alongside
// the local WASM-sandboxed `wasm_agent_*` (rvagent) tools. Lives in the
// `ruflo-agent` plugin.
import { managedAgentTools } from './mcp-tools/managed-agent-tools.js';
import {
  configureGuidanceToolProvider,
  guidanceTools,
} from './mcp-tools/guidance-tools.js';
import { autopilotTools } from './mcp-tools/autopilot-tools.js';
// ADR-150 — MetaHarness MCP tools (score / genome / mcp-scan / threat-model / oia-audit)
import { metaharnessTools } from './mcp-tools/metaharness-tools.js';
// agenticow@~0.2.3 — Copy-On-Write memory branching tools (162-byte branches);
// optional runtime dep, every handler returns `{degraded: true}` when missing.
import { agenticowTools } from './mcp-tools/agenticow-tools.js';
// agenticow step 4 — speculative branch-and-promote (A/B memory exploration).
// Optional runtime dep, degrades to `{degraded: true}` when agenticow is missing.
import { agenticowSpeculateTools } from './mcp-tools/agenticow-speculate-tools.js';
// ADR-164 — AgentBBS federated business-domain BBS rooms (Phase 1).
// Optional runtime dep, every handler returns `{degraded: true}` when missing.
import { agentbbsTools } from './mcp-tools/agentbbs-tools.js';
import { xFederationTools } from './mcp-tools/x-federation-tools.js';
import { seraphinaTools } from './mcp-tools/seraphina-tools.js';
import { xFederationJoinTools } from './mcp-tools/x-federation-join.js';
import { xFederationChannelTools } from './mcp-tools/x-federation-channels.js';
// ADR-164 Phase 2 — Business-pod template validation (pure local, no optional deps).
import { businessPodTools } from './mcp-tools/business-pod-tools.js';
// ADR-164 Phase 4 §5.1.8 — http_fetch MCP tool (secure-by-default HTTP probe
// for ops-pod synthetic-endpoint benches). Default-rejects private addresses
// + auth headers; opt-in via CLAUDE_FLOW_HTTP_FETCH_ALLOW_PRIVATE / _AUTH=1.
import { httpFetchTools } from './mcp-tools/http-fetch-tools.js';
import { missionTools } from './mcp-tools/mission-tools.js';
// ADR-402 — host-agnostic Agent Teams bus (team_create/send/inbox/spawn/…)
import { teamTools } from './mcp-tools/team-tools.js';
// Phone pairing via the opt-in @claude-flow/phone-host package (loaded lazily from ~/.ruflo/phone-host)
import { phoneTools } from './mcp-tools/phone-tools.js';
import { truthTools } from './mcp-tools/truth-tools.js';
// #1916: coverage-aware routing tools — defined in ruvector/coverage-tools.ts
// but were never registered, so the `ruflo hooks coverage-*` CLI subcommands
// failed with `Tool not found: hooks_coverage-route`.
import { coverageRouterTools } from './ruvector/coverage-tools.js';

// #1605: Only register browser tools if agent-browser is available
let _browserAvailable: boolean | null = null;
function getBrowserTools(): MCPTool[] {
  if (_browserAvailable === null) {
    try {
      execFileSync('agent-browser', ['--version'], { stdio: 'ignore', timeout: 3000 });
      _browserAvailable = true;
    } catch {
      _browserAvailable = false;
    }
  }
  return _browserAvailable ? browserTools : [];
}

/**
 * Lifecycle MCP tools for ruflo-browser session-as-skill architecture
 * (ADR-0001 ruflo-browser §7). Always registered: their handlers shell out
 * to ruvector + agent-browser + claude-flow memory and degrade gracefully
 * when those CLIs are missing.
 */
function getBrowserSessionTools(): MCPTool[] {
  return browserSessionTools;
}

/**
 * ADR-175 `browser_act` — always registered like browserSessionTools; the
 * handler itself resolves page-agent + LLM-provider availability at call
 * time and returns `{degraded: true}` rather than throwing.
 */
function getBrowserIntentTools(): MCPTool[] {
  return browserIntentTools;
}

/**
 * MCP Tool Registry
 * Maps tool names to their handler functions
 */
const TOOL_REGISTRY = new Map<string, MCPTool>();

// Register all tools
function registerTools(tools: MCPTool[]): void {
  tools.forEach(tool => {
    TOOL_REGISTRY.set(tool.name, tool);
  });
}

// Initialize registry with all available tools
registerTools([
  ...agentTools,
  ...swarmTools,
  ...memoryTools,
  ...configTools,
  ...hooksTools,
  ...fastApplyTools,
  ...taskTools,
  ...sessionTools,
  ...hiveMindTools,
  ...workflowTools,
  ...analyzeTools,
  ...progressTools,
  ...embeddingsTools,
  ...claimsTools,
  // Remote MCP exposes evaluation/status only. Administrative mutation is a
  // local CLI bootstrap/recovery operation until the server has authenticated
  // human identity propagation.
  ...policyTools.filter((tool) => ['policy_evaluate', 'policy_status'].includes(tool.name)),
  ...securityTools,
  ...transferTools,
  // V2 Compatibility tools
  ...systemTools,
  ...terminalTools,
  ...neuralTools,
  ...performanceTools,
  ...githubTools,
  ...daaTools,
  ...coordinationTools,
  ...rureTools,
  ...getBrowserTools(),
  ...getBrowserSessionTools(),
  ...getBrowserIntentTools(),
  // Phase 6: AgentDB v3 controller tools
  ...agentdbTools,
  // RuVector WASM tools
  ...ruvllmWasmTools,
  ...wasmAgentTools,
  // ADR-115: Anthropic Claude Managed Agents (cloud agent runtime)
  ...managedAgentTools,
  // Guidance & discovery tools
  ...guidanceTools,
  // Autopilot persistent completion tools
  ...autopilotTools,
  // #1916: coverage-aware routing (hooks_coverage-route / -suggest / -gaps)
  ...coverageRouterTools,
  // ADR-150 — MetaHarness static-analysis tools (5)
  ...metaharnessTools,
  // agenticow@~0.2.4 — COW memory branching (9 tools: branch/checkpoint/rollback/promote + ingest/query/diff/lineage/status, graceful-degraded when missing)
  ...agenticowTools,
  // agenticow step 4 — speculative branch-and-promote (1 tool, graceful-degraded when missing)
  ...agenticowSpeculateTools,
  // ADR-164 — AgentBBS federated business-domain BBS rooms (4 tools, Phase 1, graceful-degraded)
  ...agentbbsTools,
  ...xFederationTools,
  ...seraphinaTools,
  ...xFederationJoinTools,
  ...xFederationChannelTools,
  // ADR-164 Phase 2 + Phase 3 — business_pod_validate + business_pod_route_backend
  // (2 tools, no optional dep — schema validator + §3.4 domain-affinity router)
  ...businessPodTools,
  // ADR-164 Phase 4 §5.1.8 — http_fetch (1 tool, secure-by-default HTTP probe)
  ...httpFetchTools,
  // ADR-406 — mission semantic operations (create/plan/get/events/request_action)
  ...missionTools,
  // ADR-402 — host-agnostic Agent Teams (9 tools)
  ...teamTools,
  // Phone pairing (6 tools; report not-installed until `ruflo phone setup`)
  ...phoneTools,
  // #640 — truth scoring, verification policy and audit reports
  ...truthTools,
]);

// The capability brain consumes the completed live registry. This is injected
// after registration to keep guidance honest and avoid a registry import cycle.
configureGuidanceToolProvider(() => Array.from(TOOL_REGISTRY.values()).map((tool) => ({
  name: tool.name,
  description: tool.description,
  category: tool.category,
  tags: tool.tags,
  version: tool.version,
})));

/**
 * MCP Client Error
 */
export class MCPClientError extends Error {
  constructor(
    message: string,
    public toolName: string,
    public cause?: Error
  ) {
    super(message);
    this.name = 'MCPClientError';
  }
}

/**
 * Call an MCP tool by name with input parameters
 *
 * @param toolName - Name of the MCP tool (e.g., 'agent_spawn', 'swarm_init')
 * @param input - Input parameters for the tool
 * @param context - Optional tool context
 * @returns Promise resolving to tool result
 * @throws {MCPClientError} If tool not found or execution fails
 *
 * @example
 * ```typescript
 * // Spawn an agent
 * const result = await callMCPTool('agent_spawn', {
 *   agentType: 'coder',
 *   priority: 'normal'
 * });
 *
 * // Initialize swarm
 * const swarm = await callMCPTool('swarm_init', {
 *   topology: 'hierarchical-mesh',
 *   maxAgents: 15
 * });
 * ```
 */
export async function callMCPTool<T = unknown>(
  toolName: string,
  input: Record<string, unknown> = {},
  context?: Record<string, unknown>
): Promise<T> {
  // Look up tool in registry
  const tool = TOOL_REGISTRY.get(toolName);

  if (!tool) {
    throw new MCPClientError(
      `MCP tool not found: ${toolName}`,
      toolName
    );
  }

  try {
    // ADR-324: one policy chokepoint for every local CLI/MCP invocation.
    // Policy administration is not exempt: authorization calls the engine
    // directly, so there is no recursive MCP dispatch. In enforce mode an
    // administrator must explicitly allow policy.* actions or use the local
    // CLI bootstrap path.
    const decision = await authorizeMcpTool(toolName, input, context, classifyMcpTool(toolName));
    if (decision.enforcedOutcome !== 'allowed') {
      throw new Error(`policy-${decision.enforcedOutcome}:${decision.reason}; receipt=${decision.receiptId}`);
    }
    // Call the tool handler
    const result = await tool.handler(input, context);
    // ADR-146 P2: scan every tool result for indirect-injection before it
    // returns to the caller. The screen is opt-in via env (default off in
    // 3.10.34 — flip to default in v4) so existing pipelines keep their
    // exact behaviour while the call site is exercised by tests and
    // adopters. Telemetry from the screen lands in the shared
    // GuardrailEvent sink (P5).
    return (await applyContentBoundaryGuardrail(toolName, result)) as T;
  } catch (error) {
    // Wrap and re-throw with context
    throw new MCPClientError(
      `Failed to execute MCP tool '${toolName}': ${error instanceof Error ? error.message : String(error)}`,
      toolName,
      error instanceof Error ? error : undefined
    );
  }
}

/**
 * ADR-146 P2 — content-boundary screen on the MCP tool dispatch path.
 *
 * Default behaviour (3.10.34, legacy mode): returns the result unchanged.
 * With `CLAUDE_FLOW_STRICT_GUARDRAIL=true`, scans every string field of the
 * result; `reject` substitutes the field with a typed marker so the caller
 * can surface the rejection. The class itself (`ToolOutputGuardrail`)
 * shipped in ADR-131 P1; this call site is what closes #2149.
 *
 * Implementation note: we resolve the guardrail lazily so the cold-import
 * cost of `@claude-flow/security` does not hit every CLI invocation. Once
 * P5 wires structured telemetry, this also publishes a `GuardrailEvent`.
 */
interface ContentBoundaryGuardrail {
  scanAndEnforce: (s: string) => {
    content: string;
    action: string;
    result: {
      findings: Array<{ severity: string; category: string }>;
      highest: string;
    };
  };
}

let _guardrailPromise: Promise<ContentBoundaryGuardrail | null> | null = null;

/**
 * Resolve the optional `@claude-flow/security` package lazily.
 *
 * This package is ESM ("type": "module"), so the bare `require()` this used to
 * call is not defined in the shipped build: it threw a ReferenceError on every
 * strict-mode invocation, and the old `catch` returned the unscreened result.
 * A dynamic `import()` works in the ESM build, in CJS consumers, and in Vitest
 * (where the package is aliased to workspace source).
 */
async function getContentBoundaryGuardrail(): Promise<ContentBoundaryGuardrail | null> {
  if (_guardrailPromise === null) {
    _guardrailPromise = import('@claude-flow/security')
      .then((sec) => {
        const create = (sec as { createToolOutputGuardrail?: () => ContentBoundaryGuardrail })
          .createToolOutputGuardrail;
        return typeof create === 'function' ? create() : null;
      })
      .catch(() => null); // security package not installed in this consumer — fail open
  }
  return _guardrailPromise;
}

/**
 * A JSON-like tool result can nest strings behind `results[].content`
 * (`memory_search`) or `content[].text` (the MCP envelope). Screen those too;
 * the previous walk only looked at top-level fields, so an injection inside an
 * array element passed through even in strict mode.
 *
 * The walk is bounded so a pathological or malicious result cannot recurse
 * forever. Only arrays and plain objects are traversed; other object types
 * (Date, Buffer, Map, streams) are opaque. Unchanged subtrees are returned by
 * reference, so a clean result still leaves this function identity-identical.
 */
const MAX_GUARDRAIL_DEPTH = 64;

function rejectionMarker(
  toolName: string,
  result: { findings: Array<{ severity: string; category: string }>; highest: string },
): string {
  // `highest` is a severity, not a category. Surface the category of the
  // finding that produced it instead of writing `category=undefined`.
  const worst = result.findings.find((finding) => finding.severity === result.highest);
  return `<rejected-by-guardrail tool=${JSON.stringify(toolName)} category=${worst?.category ?? result.highest}>`;
}

function screenNestedValue(
  guardrail: ContentBoundaryGuardrail,
  toolName: string,
  value: unknown,
  depth: number,
  ancestors: WeakSet<object>,
): unknown {
  if (typeof value === 'string') {
    if (value.length === 0) return value;
    const decision = guardrail.scanAndEnforce(value);
    if (decision.action === 'reject') return rejectionMarker(toolName, decision.result);
    if (decision.action === 'redact') return decision.content;
    return value;
  }

  if (depth >= MAX_GUARDRAIL_DEPTH || value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) return value; // cycle: the MCP transport would refuse it anyway

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((entry) => {
        const next = screenNestedValue(guardrail, toolName, entry, depth + 1, ancestors);
        if (next !== entry) changed = true;
        return next;
      });
      return changed ? out : value;
    }

    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;

    let changed = false;
    const out = Object.entries(value as Record<string, unknown>).map(([key, entry]) => {
      const next = screenNestedValue(guardrail, toolName, entry, depth + 1, ancestors);
      if (next !== entry) changed = true;
      return [key, next] as const;
    });
    // fromEntries creates own data properties, so a crafted `__proto__` key in
    // a tool result cannot mutate the copy's prototype.
    return changed ? Object.fromEntries(out) : value;
  } finally {
    ancestors.delete(value);
  }
}

async function applyContentBoundaryGuardrail(toolName: string, result: unknown): Promise<unknown> {
  if (process.env.CLAUDE_FLOW_STRICT_GUARDRAIL !== 'true') return result;
  if (typeof result !== 'object' || result === null) return result;

  const guardrail = await getContentBoundaryGuardrail();
  if (!guardrail) return result;

  return screenNestedValue(guardrail, toolName, result, 0, new WeakSet());
}

/**
 * Get tool metadata by name
 *
 * @param toolName - Name of the MCP tool
 * @returns Tool metadata or undefined if not found
 */
export function getToolMetadata(toolName: string): Omit<MCPTool, 'handler'> | undefined {
  const tool = TOOL_REGISTRY.get(toolName);

  if (!tool) {
    return undefined;
  }

  // Return everything except the handler function
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    category: tool.category,
    tags: tool.tags,
    version: tool.version,
    cacheable: tool.cacheable,
    cacheTTL: tool.cacheTTL,
  };
}

/**
 * List all available MCP tools
 *
 * @param category - Optional category filter
 * @returns Array of tool metadata
 */
export function listMCPTools(category?: string): Array<Omit<MCPTool, 'handler'>> {
  const tools = Array.from(TOOL_REGISTRY.values());

  const filtered = category
    ? tools.filter(t => t.category === category)
    : tools;

  return filtered.map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    category: tool.category,
    tags: tool.tags,
    version: tool.version,
    cacheable: tool.cacheable,
    cacheTTL: tool.cacheTTL,
  }));
}

/**
 * Check if an MCP tool exists
 *
 * @param toolName - Name of the MCP tool
 * @returns True if tool exists
 */
export function hasTool(toolName: string): boolean {
  return TOOL_REGISTRY.has(toolName);
}

/**
 * Get all tool categories
 *
 * @returns Array of unique categories
 */
export function getToolCategories(): string[] {
  const categories = new Set<string>();

  TOOL_REGISTRY.forEach(tool => {
    if (tool.category) {
      categories.add(tool.category);
    }
  });

  return Array.from(categories).sort();
}

/**
 * Validate tool input against schema
 *
 * @param toolName - Name of the MCP tool
 * @param input - Input to validate
 * @returns Validation result with errors if any
 */
export function validateToolInput(
  toolName: string,
  input: Record<string, unknown>
): { valid: boolean; errors?: string[] } {
  const tool = TOOL_REGISTRY.get(toolName);

  if (!tool) {
    return {
      valid: false,
      errors: [`Tool '${toolName}' not found`],
    };
  }

  // Basic validation - check required fields
  const schema = tool.inputSchema;
  const errors: string[] = [];

  if (schema.required && Array.isArray(schema.required)) {
    for (const requiredField of schema.required) {
      if (!(requiredField in input)) {
        errors.push(`Missing required field: ${requiredField}`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors: errors.length > 0 ? errors : undefined,
  };
}

export default {
  callMCPTool,
  getToolMetadata,
  listMCPTools,
  hasTool,
  getToolCategories,
  validateToolInput,
  MCPClientError,
};
