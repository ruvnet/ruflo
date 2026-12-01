# Shared Ruflo MCP Data Source

When a Claude Code session is connected to a shared/remote Ruflo MCP server, Ruflo Console routes shared state through the host's live MCP tools (`$.tool.check` + `$.mcp.call`) instead of reading or writing local `.claude-flow/` files.

## Behavior

- **Automatic activation**: Shared mode enables automatically as soon as the session exposes a connected `ruflo` (or split namespace `ruflo-ops` / `ruflo-memory` / `ruflo-automation` / `ruflo-lab`) MCP registration. Set `sharedMcp: true` in plugin options or `RUFLO_CONSOLE_SHARED_MCP=1` to enforce shared mode even while connecting or disconnected.
- **No silent local fallback**: When MCP is `disconnected`, `denied` (host permission not granted), `unsupported` (missing equivalent MCP tool), or `unconfirmed` (write succeeded without read-back confirmation), the console surfaces the exact state and reason without falling back to local CLI commands or `.claude-flow/` disk files.
- **Split-brain prevention on task lifecycle**:
  - Task creation (both Mission Control and Task Board) calls `task_create` once, adopts the server-issued `taskId`, and confirms via `task_status` on the same registration.
  - On `task_create` timeout, the UI reports `outcome unknown` and never auto-retries (avoiding duplicate task IDs) or writes a local substitute.
  - Before submitting a dispatch prompt on the host tick, Mission Control verifies the task exists in the connected MCP workspace, updates it to `in_progress`, and reads back the same `taskId`. Any denial, `not_found`, malformed reply, or failed update aborts dispatch with zero prompt submissions.
  - Recorded task completion (`task_status` + `result`) is displayed separately from server-verified mission evidence (`mission_get` entries with `verified: true`).
- **Local vs. shared boundary**:
  - **Shared (MCP)**: Missions, Tasks, Claims, Hive/Swarm, Agents, Memory, Ruflo Workflows.
  - **Local (host)**: Terminals, Claude sessions/transcripts, Claude Workflows, and project files remain local and carry explicit source labels.
