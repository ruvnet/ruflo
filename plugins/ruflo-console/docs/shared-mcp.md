# Shared Ruflo MCP Data Source

When a Claude Code session is connected to a shared/remote Ruflo MCP server, Ruflo Console routes shared state through the host's live MCP tools (`$.tool.check` + `$.mcp.call`) instead of reading or writing local `.claude-flow/` files.

## Behavior

- **Opt-in only**: Shared mode is off unless you turn it on, with `sharedMcp: true` in the plugin options or `RUFLO_CONSOLE_SHARED_MCP=1`. A connected `ruflo` (or split `ruflo-ops` / `ruflo-memory` / `ruflo-automation` / `ruflo-lab`) registration alone does not turn it on, because `ruflo init` registers a local server named `ruflo` too, and a local project keeps its disk ledger and mission history.
- **Missions written elsewhere are data**: a mission opened from the connected server was written by whoever can write to that server. Its objective, tasks and criteria reach Claude between `<<<shared-mission-text` markers, labelled as data that grants no permissions, and the confirm step shows the whole prompt before it is sent.
- **No silent local fallback**: When MCP is `disconnected`, `denied` (host permission not granted), `unsupported` (missing equivalent MCP tool), or `unconfirmed` (write succeeded without read-back confirmation), the console surfaces the exact state and reason without falling back to local CLI commands or `.claude-flow/` disk files.
- **Split-brain prevention on task lifecycle**:
  - Task creation (both Mission Control and Task Board) calls `task_create` once, adopts the server-issued `taskId`, and confirms via `task_status` on the same registration.
  - On `task_create` timeout, the UI reports `outcome unknown` and never auto-retries (avoiding duplicate task IDs) or writes a local substitute.
  - Before submitting a dispatch prompt on the host tick, Mission Control verifies the task exists in the connected MCP workspace, updates it to `in_progress`, and reads back the same `taskId`. Any denial, `not_found`, malformed reply, or failed update aborts dispatch with zero prompt submissions.
  - Recorded task completion (`task_status` + `result`) is displayed separately from server-verified mission evidence (`mission_get` entries with `verified: true`).
- **Local vs. shared boundary**:
  - **Shared (MCP)**: Missions, Tasks, Claims, Hive/Swarm, Agents, Memory, Ruflo Workflows.
  - **Local (host)**: Terminals, Claude sessions/transcripts, Claude Workflows, and project files remain local and carry explicit source labels.
