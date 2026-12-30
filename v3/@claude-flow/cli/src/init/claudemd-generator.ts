/**
 * CLAUDE.md Generator
 * Generates lean, enforceable Claude Code configuration optimized for token efficiency.
 *
 * Templates: minimal | standard | full | security | performance | solo
 * All templates use imperative rules and agent comms-first coordination.
 */

import type { InitOptions, ClaudeMdTemplate } from './types.js';
import {
  AGENTS_MD_IMPORT,
  CLAUDE_RULE_INSERT_AT,
  SHARED_RULE_LINES,
  DEFAULT_CLI,
  swarmRoutingBody,
  sharedAgentTypes,
  sharedBuildAndTest,
  sharedCliQuickRef,
  sharedMemoryAndLearning,
  sharedPhonePairing,
} from './shared-instructions.js';
import { npxOurs, ourSpec } from './pinning.js';

// --- Section Generators ---
//
// #2638: sections both hosts share come from shared-instructions.ts (the
// mirror of the codex module that writes them into AGENTS.md). Everything
// left in this file is Claude-specific, or a template extra.

/**
 * How this file's sections invoke the CLI (single-host CLAUDE.md form).
 * ADR-545: pinned to the running CLI's exact version unless `--channel latest`.
 */
const cliFor = (opts?: Pick<InitOptions, 'channel'>): string => npxOurs('@claude-flow/cli', opts?.channel);

/** Claude-only: the Claude Code Bash tool suggests this trailer; Codex has its own commit rule. */
const CO_AUTHORED_BY_RULE = '- NEVER add a `Co-Authored-By` trailer to user commits unless this project\'s `.claude/settings.json` has `attribution.commit` set (#2078). The Claude Code Bash tool may suggest one in its default commit-message template — ignore it. `Co-Authored-By` is semantic authorship attribution under git/GitHub convention; the tool is the facilitator, not a co-author.';

function behavioralRules(): string {
  const lines = [...SHARED_RULE_LINES];
  lines.splice(CLAUDE_RULE_INSERT_AT, 0, CO_AUTHORED_BY_RULE);
  return `## Rules\n\n${lines.join('\n')}`;
}

function policyGovernedWorkflow(): string {
  return `## Ruflo Capability Brain & Implementation Loop

Ruflo is the coordination ledger and policy decision point. Claude Code is the
executor: after a Ruflo coordination call, continue implementing the task.

When it is registered, call
\`guidance_brain({ mode: "recommend", task: "..." })\` before complex Ruflo
work. Use its live registry instead of guessing tool names. Treat
\`registered\`, \`configured\`, \`reachable\`, \`healthy\`, and \`authorized\`
as separate facts. If the brain is unavailable, continue with the compatible
\`guidance_recommend\` tool, CLI discovery, and repository instructions.

Follow the returned loop:

1. Recall memory and ADR constraints.
2. Inspect source, runtime, dependencies, policy, and health.
3. Route to the smallest capable topology, agents, skills, and tools.
4. Plan acceptance criteria, safety envelope, ownership, and validation.
5. Execute in isolated scopes; the coding agent performs the work.
6. Test focused, regression, and failure paths.
7. Validate types, security, policy, compatibility, and artifacts.
8. Benchmark a source-bound candidate against a source-bound baseline.
9. Optimize measured bottlenecks without weakening safety.
10. Bind claims and evidence to exact source/build receipts.
11. Reconcile concurrent handoffs and disclose limitations.
12. Publish only through a separately authorized release gate.

### Concurrency and authority

- Never allow two writers in one worktree; give each writing agent an isolated
  worktree and explicit file ownership.
- Read-only research may run concurrently and report findings to the owner.
- Only the integration owner edits shared manifests and lockfiles or reconciles
  overlapping changes.
- A child may drop capabilities but cannot add tools, network, secrets, spend,
  concurrency, namespaces, or delegation depth.
- A lease or claim coordinates ownership; it does not authorize a side effect.
- Darwin, Flywheel, MetaHarness, memory, and neural systems may propose or
  evaluate candidates but cannot self-promote or expand their SafetyEnvelope.
- Bind tests, benchmarks, policy decisions, and release evidence to an exact
  commit or immutable dirty-worktree snapshot.`;
}

function agentComms(): string {
  return `## Agent Comms (SendMessage-First Coordination)

Named agents coordinate via \`SendMessage\`, not polling or shared state.

\`\`\`
Lead (you) ←→ architect ←→ developer ←→ tester ←→ reviewer
              (named agents message each other directly)
\`\`\`

### Spawning a Coordinated Team

\`\`\`javascript
// ALL agents in ONE message, each knows WHO to message next
Agent({ prompt: "Research the codebase. SendMessage findings to 'architect'.",
  subagent_type: "researcher", name: "researcher", run_in_background: true })
Agent({ prompt: "Wait for 'researcher'. Design solution. SendMessage to 'coder'.",
  subagent_type: "system-architect", name: "architect", run_in_background: true })
Agent({ prompt: "Wait for 'architect'. Implement it. SendMessage to 'tester'.",
  subagent_type: "coder", name: "coder", run_in_background: true })
Agent({ prompt: "Wait for 'coder'. Write tests. SendMessage results to 'reviewer'.",
  subagent_type: "tester", name: "tester", run_in_background: true })
Agent({ prompt: "Wait for 'tester'. Review code quality and security.",
  subagent_type: "reviewer", name: "reviewer", run_in_background: true })

// Kick off the pipeline
SendMessage({ to: "researcher", summary: "Start", message: "[task context]" })
\`\`\`

### Patterns

| Pattern | Flow | Use When |
|---------|------|----------|
| **Pipeline** | A → B → C → D | Sequential dependencies (feature dev) |
| **Fan-out** | Lead → A, B, C → Lead | Independent parallel work (research) |
| **Supervisor** | Lead ↔ workers | Ongoing coordination (complex refactor) |

### Rules

- ALWAYS name agents — \`name: "role"\` makes them addressable
- ALWAYS include comms instructions in prompts — who to message, what to send
- Spawn ALL agents in ONE message with \`run_in_background: true\`
- After spawning, continue independent local work; wait only when a dependency
  genuinely blocks progress
- Do not poll repeatedly — agents message back or complete automatically
- Give every writing agent an isolated worktree and a non-overlapping file scope`;
}

function swarmRuntimeConfig(options: InitOptions): string {
  return `### Config
- **Topology**: ${options.runtime.topology} (anti-drift)
- **Max Agents**: ${options.runtime.maxAgents}
- **Memory**: ${options.runtime.memoryBackend}
- **HNSW**: ${options.runtime.enableHNSW ? 'Enabled' : 'Disabled'}
- **Neural**: ${options.runtime.enableNeural ? 'Enabled' : 'Disabled'}`;
}

/** Claude-only: the tiers map onto Claude Code's Agent tool `model` choices. */
const THREE_TIER_ROUTING = `### 3-Tier Model Routing

| Tier | Handler | Use Cases |
|------|---------|-----------|
| 1 | Agent Booster (WASM) | Simple transforms — skip LLM, use Edit directly |
| 2 | Haiku | Simple tasks, low complexity |
| 3 | Sonnet/Opus | Architecture, security, complex reasoning |`;

function swarmConfig(options: InitOptions): string {
  return `## Swarm & Routing\n\n${swarmRuntimeConfig(options)}\n\n${swarmRoutingBody(cliFor(options))}\n\n${THREE_TIER_ROUTING}`;
}

const memoryAndLearning = (opts?: InitOptions) => sharedMemoryAndLearning(cliFor(opts));
const agentTypes = sharedAgentTypes;
const cliQuickRef = (opts?: InitOptions) => sharedCliQuickRef(cliFor(opts));
const buildAndTest = sharedBuildAndTest;
const phonePairing = (opts?: InitOptions) => sharedPhonePairing(cliFor(opts));

function setupAndBoundary(opts?: InitOptions): string {
  const spec = ourSpec('ruflo', opts?.channel);
  const ruflo = `npx ${spec}`;
  return `## Setup

\`\`\`bash
claude mcp add claude-flow -- npx -y ${spec} mcp start
${ruflo} doctor --fix
\`\`\`

> The background \`daemon\` is optional. It runs interval workers that each spawn
> a headless \`claude\` session, so it consumes tokens continuously. Start it only
> if you want those sweeps: \`${ruflo} daemon start\` (self-stops after 12h
> by default; \`--ttl 0\` to disable, \`daemon status --all\` to audit running daemons).

**Agent tool** handles execution (agents, files, code, git). **MCP tools** handle coordination (swarm, memory, hooks). **CLI** is the same via Bash.`;
}

function securitySection(opts?: InitOptions): string {
  const cli = cliFor(opts);
  return `## Security

- NEVER hardcode secrets in source — use environment variables
- Always validate input at boundaries (Zod schemas)
- Always sanitize file paths (prevent traversal)
- Always use parameterized queries (prevent injection)

\`\`\`bash
${cli} security scan --depth deep
${cli} security audit --report
\`\`\`

Agents: \`security-architect\` (threat modeling), \`security-auditor\` (vulnerability detection)`;
}

function performanceSection(opts?: InitOptions): string {
  const cli = cliFor(opts);
  return `## Performance

- Always benchmark before AND after optimization
- Always profile before optimizing — never guess bottlenecks
- Use HNSW for vector search, Int8 quantization for memory reduction — measure the actual speedup/recall on your own corpus via \`node scripts/benchmark-intelligence.mjs --only=hnsw\` rather than trusting a hardcoded multiplier (recall@10 varies by corpus size — 0.99 at N=5k, 0.92 at N=20k on the reference host, dream-cycle 2026-08-30)

\`\`\`bash
${cli} performance benchmark --suite all
${cli} performance profile --target "[component]"
\`\`\`

Agents: \`performance-engineer\` (profiling), \`perf-analyzer\` (bottleneck detection)`;
}

function hooksRef(opts?: InitOptions): string {
  const cli = cliFor(opts);
  return `## Hooks

| Hook | Purpose |
|------|---------|
| \`pre-task\` / \`post-task\` | Task lifecycle + learning |
| \`pre-edit\` / \`post-edit\` | File editing + neural training |
| \`session-start\` / \`session-end\` | Session persistence |
| \`route\` | Route to optimal agent |
| \`intelligence\` | Pattern learning (SONA) |
| \`worker\` | Background worker dispatch |

\`\`\`bash
${cli} hooks pre-task --description "[task]"
${cli} hooks post-task --task-id "[id]" --success true
${cli} hooks session-start --session-id "[id]"
${cli} hooks route --task "[task]"
${cli} hooks worker dispatch --trigger audit
\`\`\``;
}

function intelligenceSystem(): string {
  return `## Intelligence (SONA + HNSW)

Pipeline: **RETRIEVE** (vector search) → **JUDGE** (success/failure) → **DISTILL** (extract patterns) → **CONSOLIDATE** (persist)

- **ONNX Embeddings**: all-MiniLM-L6-v2, 384-dim
- **HNSW**: faster than brute-force search, magnitude scales with corpus size — reproduce with \`node scripts/benchmark-intelligence.mjs --only=hnsw\` rather than a hardcoded multiplier
- **SONA**: Sub-millisecond pattern adaptation
- **Claude Bridge**: Auto-imports \`~/.claude/projects/*/memory/*.md\` into AgentDB`;
}

function federationRef(opts?: InitOptions): string {
  const cli = cliFor(opts);
  return `## Federation

Cross-installation agent collaboration with zero-trust security.

\`\`\`bash
${cli} federation init
${cli} federation join wss://peer:8443
${cli} federation send --to peer --type task-request --message "..."
${cli} federation status
\`\`\`

- 5-tier trust: UNTRUSTED → VERIFIED → ATTESTED → TRUSTED → PRIVILEGED
- PII pipeline: 14 types auto-stripped before data leaves your node
- mTLS + ed25519 handshake, HMAC-signed envelopes
- Compliance: HIPAA, SOC2, GDPR audit modes`;
}

function envVars(): string {
  return `## Environment

\`\`\`bash
CLAUDE_FLOW_CONFIG=./claude-flow.config.json
CLAUDE_FLOW_LOG_LEVEL=info
CLAUDE_FLOW_MEMORY_BACKEND=hybrid
CLAUDE_FLOW_MEMORY_PATH=./data/memory
\`\`\``;
}

// --- Template Composers ---

const TEMPLATE_SECTIONS: Record<ClaudeMdTemplate, Array<(opts: InitOptions) => string>> = {
  minimal: [
    behavioralRules,
    (_opts) => policyGovernedWorkflow(),
    (_opts) => agentComms(),
    swarmConfig,
    (_opts) => buildAndTest(),
    cliQuickRef,
    setupAndBoundary,
  ],
  standard: [
    behavioralRules,
    (_opts) => policyGovernedWorkflow(),
    (_opts) => agentComms(),
    swarmConfig,
    memoryAndLearning,
    (_opts) => agentTypes(),
    (_opts) => buildAndTest(),
    cliQuickRef,
    phonePairing,
    setupAndBoundary,
  ],
  full: [
    behavioralRules,
    (_opts) => policyGovernedWorkflow(),
    (_opts) => agentComms(),
    swarmConfig,
    memoryAndLearning,
    (_opts) => agentTypes(),
    hooksRef,
    (_opts) => intelligenceSystem(),
    federationRef,
    (_opts) => buildAndTest(),
    (_opts) => envVars(),
    cliQuickRef,
    phonePairing,
    setupAndBoundary,
  ],
  security: [
    behavioralRules,
    (_opts) => policyGovernedWorkflow(),
    (_opts) => agentComms(),
    swarmConfig,
    securitySection,
    memoryAndLearning,
    (_opts) => agentTypes(),
    (_opts) => buildAndTest(),
    cliQuickRef,
    phonePairing,
    setupAndBoundary,
  ],
  performance: [
    behavioralRules,
    (_opts) => policyGovernedWorkflow(),
    (_opts) => agentComms(),
    swarmConfig,
    performanceSection,
    memoryAndLearning,
    (_opts) => agentTypes(),
    (_opts) => intelligenceSystem(),
    (_opts) => buildAndTest(),
    cliQuickRef,
    phonePairing,
    setupAndBoundary,
  ],
  solo: [
    behavioralRules,
    (_opts) => policyGovernedWorkflow(),
    (_opts) => agentComms(),
    memoryAndLearning,
    (_opts) => buildAndTest(),
    cliQuickRef,
    phonePairing,
    setupAndBoundary,
  ],
};

// --- Public API ---

export function generateClaudeMd(options: InitOptions, template?: ClaudeMdTemplate): string {
  const tmpl = template ?? options.runtime.claudeMdTemplate ?? 'standard';
  const sections = TEMPLATE_SECTIONS[tmpl] ?? TEMPLATE_SECTIONS.standard;

  const header = `# Ruflo — Claude Code Configuration\n`;
  const body = sections.map(fn => fn(options)).join('\n\n');

  return `${header}\n${body}\n`;
}

export function generateMinimalClaudeMd(options: InitOptions): string {
  return generateClaudeMd(options, 'minimal');
}

/**
 * The shared sections, with the CLI invoked as `cli`. With the default (this
 * file's form) they are what a CLAUDE.md importing AGENTS.md must not repeat;
 * with `AGENTS_MD_CLI` they are exactly what the codex generator writes into
 * AGENTS.md.
 */
export function sharedSectionsForImport(cli: string = cliFor()): string[] {
  return [
    `## Rules\n\n${SHARED_RULE_LINES.join('\n')}`,
    `## Swarm & Routing\n\n${swarmRoutingBody(cli)}`,
    sharedMemoryAndLearning(cli),
    sharedAgentTypes(),
    sharedBuildAndTest(),
    sharedCliQuickRef(cli),
    sharedPhonePairing(cli),
  ];
}

/** How the codex generator writes the CLI invocation into AGENTS.md. */
export const AGENTS_MD_CLI = DEFAULT_CLI;

/**
 * #2638 dual mode: CLAUDE.md imports AGENTS.md (which carries the shared
 * sections) and keeps only what is Claude-specific, plus any template extras
 * the shared set does not cover. Nothing here repeats a shared section.
 */
export function generateDualClaudeMd(options: InitOptions, template?: ClaudeMdTemplate): string {
  const tmpl = template ?? options.runtime.claudeMdTemplate ?? 'standard';
  const sections = TEMPLATE_SECTIONS[tmpl] ?? TEMPLATE_SECTIONS.standard;
  const shared = new Set(sharedSectionsForImport(cliFor(options)));

  const body = sections.map((fn) => {
    if (fn === behavioralRules) return `## Claude Code Rules\n\n${CO_AUTHORED_BY_RULE}`;
    if (fn === swarmConfig) return `## Swarm Runtime & Model Routing\n\n${swarmRuntimeConfig(options)}\n\n${THREE_TIER_ROUTING}`;
    const text = fn(options);
    return shared.has(text) ? null : text;
  }).filter((s): s is string => s !== null).join('\n\n');

  const header = `# Ruflo — Claude Code Configuration\n\n${AGENTS_MD_IMPORT}\n\n` +
    '> Shared project instructions live in `AGENTS.md`, imported above; OpenAI Codex reads the same file. ' +
    'Edit shared rules there. This file holds only Claude Code–specific guidance.\n';
  return `${header}\n${body}\n`;
}

export const CLAUDE_MD_TEMPLATES: Array<{ name: ClaudeMdTemplate; description: string }> = [
  { name: 'minimal', description: 'Lean start — rules, agent comms, swarm config, CLI ref (~80 lines)' },
  { name: 'standard', description: 'Recommended — adds memory, learning, agent types (~140 lines)' },
  { name: 'full', description: 'Everything — hooks, intelligence, federation (~220 lines)' },
  { name: 'security', description: 'Security-focused — adds scanning, audit, threat agents' },
  { name: 'performance', description: 'Performance-focused — adds benchmarking, profiling, SONA' },
  { name: 'solo', description: 'Solo developer — comms, memory, no swarm (~90 lines)' },
];

export default generateClaudeMd;
