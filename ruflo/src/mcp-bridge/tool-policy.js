// Tool capability policy for the MCP bridges.
//
// One reviewed allowlist assigns a capability to every tool the bridge may
// offer. The bridge asks this module when it builds its tool list, so a tool
// that is denied is neither listed nor callable, and a denied call is refused
// before anything is sent to a backend.
//
// Unknown tools are denied. A tool is known only if its backend and exact
// name appear in BACKEND_TOOL_CAPABILITIES below. A name that merely looks
// harmless, or a new tool a backend adds in a later release, gets no
// capability and stays hidden until someone traces its handler and adds it.
//
// This file is shared by ruflo/src/mcp-bridge and ruflo/src/ruvocal/mcp-bridge.
// The two copies must be byte-identical; test-tool-policy.mjs checks that.
//
// Capabilities, least to most dangerous:
//   read    no side effects; reads the backend's own state
//   state   writes only the backend's own data store, at paths the caller
//           cannot choose
//   search  the bridge's built-in search, sent to operator-configured endpoints
//   network outbound requests the caller can direct
//   file    reads or writes filesystem paths the caller can influence
//   shell   runs processes or code
//
// read, state and search are allowed by default. Operators opt into the rest
// with MCP_ALLOW_CAPABILITIES (comma list, e.g. "network,file").
// MCP_ENABLE_TERMINAL=true remains an alias for allowing "shell".

export const CAPABILITIES = Object.freeze(["read", "state", "search", "network", "file", "shell"]);
const DEFAULT_ALLOWED = Object.freeze(["read", "state", "search"]);

export const BUILTIN_CAPABILITIES = Object.freeze({
  search: "search",
  web_research: "search",
  guidance: "read",
});

// Traced against ruflo 3.82.0 and ruvector 0.3.29 (2026-12-02). Only tools in
// groups that are enabled by default were reviewed. Tools from the opt-in
// groups (security, browser, neural, agentic-flow, gemini) and from Claude
// Code have no entry, so they stay hidden even when their group is enabled.
// Each entry was assigned by reading the tool's handler code.
//
// Judgement calls, so a later reviewer can revisit them:
// - Downloading the fixed embedding model on first use is not "network": the
//   caller cannot direct it. Tools whose only outbound request is that download
//   are "state".
// - ruflo memory_* tools that accept a database path are "file".
// - A fixed `node -e` header probe (graph-edge-writer) still spawns a process.
//   The tools the review traced to it are "shell"; other tools that open the
//   memory database may reach the same harmless probe.
// - No config_* tool has an entry: config_set, config_import and config_reset
//   change settings, such as the model endpoint, that other tools act on, and
//   the read tools are held back until their output has been reviewed.
// - swarm_shutdown is "file": it runs agent_terminate's cleanup, which deletes
//   a memory branch path recorded when the agent was spawned.
export const BACKEND_TOOL_CAPABILITIES = Object.freeze({
  ruflo: Object.freeze({
    "agent_execute": "network",
    "agent_health": "read",
    "agent_list": "read",
    "agent_logs": "read",
    "agent_pool": "state",
    "agent_spawn": "file",
    "agent_status": "read",
    "agent_terminate": "file",
    "agent_update": "state",
    "agentdb_batch": "state",
    "agentdb_causal-edge": "shell",
    "agentdb_causal-edge-delete": "state",
    "agentdb_causal-node-delete": "state",
    "agentdb_consolidate": "state",
    "agentdb_context-synthesize": "state",
    "agentdb_controllers": "state",
    "agentdb_episode-delete": "state",
    "agentdb_episode-get": "state",
    "agentdb_episode-list": "state",
    "agentdb_episode-recall": "state",
    "agentdb_episode-update": "state",
    "agentdb_feedback": "state",
    "agentdb_graph-pathfinder": "shell",
    "agentdb_graph-query": "shell",
    "agentdb_health": "state",
    "agentdb_hierarchical-delete": "state",
    "agentdb_hierarchical-get": "state",
    "agentdb_hierarchical-list": "state",
    "agentdb_hierarchical-recall": "state",
    "agentdb_hierarchical-stats": "state",
    "agentdb_hierarchical-store": "state",
    "agentdb_pattern-get": "state",
    "agentdb_pattern-list": "state",
    "agentdb_pattern-search": "state",
    "agentdb_pattern-store": "state",
    "agentdb_route": "state",
    "agentdb_semantic-route": "state",
    "agentdb_session-end": "state",
    "agentdb_session-start": "state",
    "agentdb_skill-get": "state",
    "agentdb_skill-list": "state",
    "analyze_diff": "shell",
    "analyze_diff-classify": "shell",
    "analyze_diff-reviewers": "shell",
    "analyze_diff-risk": "shell",
    "analyze_diff-stats": "shell",
    "analyze_file-risk": "read",
    "coordination_consensus": "state",
    "coordination_load_balance": "state",
    "coordination_metrics": "read",
    "coordination_node": "state",
    "coordination_orchestrate": "state",
    "coordination_sync": "state",
    "coordination_topology": "state",
    "embeddings_compare": "state",
    "embeddings_generate": "state",
    "embeddings_hyperbolic": "read",
    "embeddings_init": "state",
    "embeddings_neural": "state",
    "embeddings_rabitq_build": "state",
    "embeddings_rabitq_search": "state",
    "embeddings_rabitq_status": "read",
    "embeddings_search": "state",
    "embeddings_status": "state",
    "github_issue_track": "shell",
    "github_metrics": "shell",
    "github_pr_manage": "shell",
    "github_repo_analyze": "shell",
    "github_workflow": "shell",
    "hive-mind_broadcast": "state",
    "hive-mind_consensus": "state",
    "hive-mind_init": "state",
    "hive-mind_join": "state",
    "hive-mind_leave": "state",
    "hive-mind_memory": "state",
    "hive-mind_optimize-memory": "state",
    "hive-mind_shutdown": "state",
    "hive-mind_spawn": "state",
    "hive-mind_status": "read",
    "hooks_build-agents": "file",
    "hooks_codemod": "file",
    "hooks_coverage-gaps": "file",
    "hooks_coverage-route": "file",
    "hooks_coverage-suggest": "file",
    "hooks_explain": "read",
    "hooks_fast-apply": "file",
    "hooks_init": "read",
    "hooks_intelligence": "state",
    "hooks_intelligence-reset": "state",
    "hooks_intelligence_attention": "state",
    "hooks_intelligence_learn": "state",
    "hooks_intelligence_pattern-search": "state",
    "hooks_intelligence_pattern-store": "state",
    "hooks_intelligence_stats": "read",
    "hooks_intelligence_trajectory-end": "state",
    "hooks_intelligence_trajectory-start": "state",
    "hooks_intelligence_trajectory-step": "shell",
    "hooks_intelligence_unified-stats": "read",
    "hooks_intelligence_verified-ingest": "shell",
    "hooks_list": "read",
    "hooks_metrics": "read",
    "hooks_model-outcome": "state",
    "hooks_model-route": "state",
    "hooks_model-stats": "read",
    "hooks_model-verify": "state",
    "hooks_notify": "read",
    "hooks_post-command": "state",
    "hooks_post-edit": "state",
    "hooks_post-task": "shell",
    "hooks_pre-command": "read",
    "hooks_pre-edit": "read",
    "hooks_pre-task": "file",
    "hooks_pretrain": "file",
    "hooks_route": "state",
    "hooks_session-end": "state",
    "hooks_session-restore": "read",
    "hooks_session-start": "shell",
    "hooks_task-completed": "state",
    "hooks_teammate-idle": "read",
    "hooks_transfer": "file",
    "hooks_worker-cancel": "state",
    "hooks_worker-detect": "state",
    "hooks_worker-dispatch": "shell",
    "hooks_worker-list": "read",
    "hooks_worker-status": "read",
    "memory_bridge_status": "state",
    "memory_cleanup": "state",
    "memory_compress": "state",
    "memory_delete": "file",
    "memory_detailed-stats": "state",
    "memory_export": "file",
    "memory_import": "file",
    "memory_import_claude": "shell",
    "memory_list": "file",
    "memory_list_scopes": "file",
    "memory_migrate": "state",
    "memory_retrieve": "file",
    "memory_search": "file",
    "memory_search_unified": "state",
    "memory_stats": "file",
    "memory_store": "file",
    "performance_benchmark": "state",
    "performance_bottleneck": "state",
    "performance_metrics": "read",
    "performance_optimize": "state",
    "performance_profile": "state",
    "performance_report": "state",
    "progress_check": "read",
    "progress_summary": "read",
    "progress_sync": "state",
    "progress_watch": "read",
    "session_current": "read",
    "session_delete": "state",
    "session_export": "file",
    "session_import": "file",
    "session_info": "read",
    "session_list": "read",
    "session_restore": "state",
    "session_save": "state",
    "swarm_health": "state",
    "swarm_init": "state",
    "swarm_pheromone_status": "state",
    "swarm_pheromone_update": "state",
    "swarm_shutdown": "file",
    "swarm_status": "state",
    "system_health": "state",
    "system_info": "read",
    "system_metrics": "state",
    "system_reset": "state",
    "system_status": "read",
    "task_assign": "state",
    "task_cancel": "state",
    "task_complete": "state",
    "task_create": "state",
    "task_list": "read",
    "task_retry": "state",
    "task_status": "read",
    "task_summary": "read",
    "task_update": "state",
    "terminal_close": "state",
    "terminal_create": "shell",
    "terminal_execute": "shell",
    "terminal_history": "read",
    "terminal_list": "read",
    "workflow_cancel": "state",
    "workflow_create": "state",
    "workflow_delete": "state",
    "workflow_execute": "network",
    "workflow_list": "read",
    "workflow_pause": "state",
    "workflow_resume": "network",
    "workflow_run": "state",
    "workflow_status": "read",
    "workflow_stop": "state",
    "workflow_template": "state",
    "workflow_validate": "file",
  }),
  ruvector: Object.freeze({
    "hooks_algorithms_list": "read",
    "hooks_ast_analyze": "shell",
    "hooks_ast_complexity": "shell",
    "hooks_attention_info": "read",
    "hooks_batch_learn": "state",
    "hooks_build_agents": "shell",
    "hooks_capabilities": "read",
    "hooks_coedit_record": "state",
    "hooks_coedit_suggest": "read",
    "hooks_compress": "state",
    "hooks_compress_get": "read",
    "hooks_compress_stats": "read",
    "hooks_compress_store": "state",
    "hooks_coverage_route": "shell",
    "hooks_coverage_suggest": "shell",
    "hooks_diff_analyze": "shell",
    "hooks_diff_classify": "shell",
    "hooks_diff_similar": "shell",
    "hooks_doctor": "shell",
    "hooks_error_record": "state",
    "hooks_error_suggest": "read",
    "hooks_export": "read",
    "hooks_force_learn": "state",
    "hooks_forget": "state",
    "hooks_git_churn": "shell",
    "hooks_gnn_info": "read",
    "hooks_graph_cluster": "shell",
    "hooks_graph_mincut": "shell",
    "hooks_import": "state",
    "hooks_init": "shell",
    "hooks_learn": "state",
    "hooks_learning_config": "state",
    "hooks_learning_stats": "read",
    "hooks_learning_update": "state",
    "hooks_memory_get": "read",
    "hooks_memory_list": "read",
    "hooks_memory_update": "state",
    "hooks_pretrain": "shell",
    "hooks_rag_context": "shell",
    "hooks_recall": "read",
    "hooks_remember": "state",
    "hooks_route": "read",
    "hooks_route_enhanced": "file",
    "hooks_security_scan": "shell",
    "hooks_stats": "read",
    "hooks_subscribe_snapshot": "read",
    "hooks_suggest_context": "read",
    "hooks_swarm_recommend": "read",
    "hooks_trajectory_begin": "state",
    "hooks_trajectory_end": "state",
    "hooks_trajectory_step": "state",
    "hooks_verify": "shell",
    "hooks_watch_status": "read",
  }),
});

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

export function allowedCapabilities(env = {}) {
  const allowed = new Set(DEFAULT_ALLOWED);
  const extra = typeof env.MCP_ALLOW_CAPABILITIES === "string" ? env.MCP_ALLOW_CAPABILITIES : "";
  for (const raw of extra.split(",")) {
    const capability = raw.trim().toLowerCase();
    if (CAPABILITIES.includes(capability)) allowed.add(capability);
  }
  if (env.MCP_ENABLE_TERMINAL === "true") allowed.add("shell");
  return allowed;
}

export function capabilityOf(backend, toolName) {
  if (typeof backend !== "string" || typeof toolName !== "string") return null;
  if (!hasOwn(BACKEND_TOOL_CAPABILITIES, backend)) return null;
  const table = BACKEND_TOOL_CAPABILITIES[backend];
  return hasOwn(table, toolName) ? table[toolName] : null;
}

export function builtinCapabilityOf(toolName) {
  return typeof toolName === "string" && hasOwn(BUILTIN_CAPABILITIES, toolName)
    ? BUILTIN_CAPABILITIES[toolName]
    : null;
}

export function createToolPolicy(env = {}) {
  const allowed = allowedCapabilities(env);
  const permits = (capability) => capability !== null && allowed.has(capability);
  return Object.freeze({
    allowed: Object.freeze([...allowed]),
    allowsBuiltin: (toolName) => permits(builtinCapabilityOf(toolName)),
    allows: (backend, toolName) => permits(capabilityOf(backend, toolName)),
    // Why a tool is withheld, for logs: "unreviewed" or the capability it needs.
    reason: (backend, toolName) => capabilityOf(backend, toolName) ?? "unreviewed",
  });
}
