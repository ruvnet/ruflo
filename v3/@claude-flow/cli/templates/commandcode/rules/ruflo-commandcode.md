# Ruflo on Command Code — host doctrine

You are running **inside Command Code**, not Claude Code. Ruflo is the harness (orchestrator/ledger).
**You** execute.

## Division of labor

| Layer | Role |
|-------|------|
| **Command Code** | Executor — edit files, shell, tests, `agent` tool, synthesize |
| **Ruflo MCP/CLI** | Orchestrator — memory, swarm records, team bus, learning, security hooks |

After any `swarm_init` / `team_create` / `agent_spawn` / MCP coordination call: **immediately continue working**.
Never wait for Ruflo to "build the feature." It does not execute code.

## Tool map (Claude / CLAUDE.md → Command Code)

| Claude / CLAUDE.md | Command Code |
|--------------------|--------------|
| `Task(...)` / Agent Teams spawn | `agent` tool (`subagent_type`: `ruflo-architect`, `ruflo-coder`, `ruflo-tester`, `ruflo-reviewer`, or built-in `explore` / `plan` / `general`; `run_in_background: true` for parallel) |
| `SendMessage` | Ruflo MCP `team_send` / `team_inbox` (host-agnostic bus) — or CLI `{{TEAM_BUS_CMD}}` |
| `TodoWrite` | `todo_write` |
| `Bash` | `shell_command` |
| `Read` / `Grep` / `Glob` | `read_file` / `grep` / `glob` / `read_directory` |
| `Write` / `Edit` / `MultiEdit` | `write_file` / `edit_file` |
| `mcp__claude-flow__*` / `mcp__ruflo__*` | `mcp__ruflo__<tool>` directly (e.g. `mcp__ruflo__memory_search`) |
| Haiku / Sonnet / Opus routing | Ignore Anthropic tiers; use Command Code `/model` or per-agent `model` only when needed |

## MCP usage

1. Call the fully-qualified tool name directly: `mcp__ruflo__memory_search`, `mcp__ruflo__team_create`, …
2. Prefer the memory + team/swarm subset over flooding with all 300+ tools.
3. If the `ruflo` server is not connected, run the CLI:
   `{{RUFLO_MCP_CMD}}` starts it; `npx -y ruflo@latest <command>` works for memory/swarm/doctor.

## Before complex work (mandatory)

1. `mcp__ruflo__memory_search` (namespace `patterns` when available) for similar past solutions.
2. If `ruvnet-brain` / `search_ruvnet` is available: ground stack choices in real rUv source **before** recommending defaults.
3. For multi-file / multi-role work: open a **named team** pipeline (see Agent Teams below).

## After success (mandatory)

Store what worked via `mcp__ruflo__memory_store` (namespace `patterns`): approach, files, gotchas, commands.

## Agent Teams on Command Code (comms-first)

Named agents coordinate via the **Ruflo team bus** (MCP), not proprietary Claude `SendMessage`.

### Preferred pipeline

```
lead (you)
  → team_create(host: "commandcode") → team_plan → team_spawn (one per role)
  → call `agent` tool in ONE message for every teammate (run_in_background: true)
  → each agent handoff via team_send / memory key
  → after a teammate reports back: team_on_stop(team, agent) → spawn next step
  → lead synthesizes, team_shutdown
```

### Spawn contract

- `mcp__ruflo__team_spawn` returns `spawnPlan.host.commandcode.args`:
  `{ subagent_type, description, prompt, run_in_background }`. Pass them to the `agent` tool as-is.
- `description` is `<role>:<agent>@<team>` — keep it unchanged.
- Nesting depth is 1: only the lead spawns; children must not call `agent` / `agent_output`.
- Command Code has **no `SubagentStop` hook**: the lead calls `mcp__ruflo__team_on_stop` (or
  `{{TEAM_BUS_CMD}} on-stop --team <TEAM> --agent <AGENT>`) when a teammate finishes, so the plan advances.
- `.commandcode/agents/ruflo-*.md` are the team roles (architect / coder / tester / reviewer).
- `run_in_background: true` detaches the run; collect with `agent_output` (wait/status) or let the
  result arrive automatically when the run finishes.

### Defaults

| Role | Prompt constraint | Isolation |
|------|-------------------|-----------|
| researcher / architect / reviewer | read-only (no write/edit tools) | lead tree |
| coder / implementer | full tools | call `enter_worktree` when available |
| tester | full tools | `enter_worktree` when writing tests |

- Always pass a clear **name/role** in the prompt ("You are architect on team feature-x").
- Tell each agent **who to message next** and **what artifact to produce**.
- Prefer short cycles with verification gates over one giant agent.
- Hierarchical topology for coding swarms; max ~6–8 concurrent workers.

## Skills

- Project skills live under `.commandcode/skills/`; user skills under `~/.commandcode/skills/`.
- High-value first: `swarm-orchestration`, `swarm-advanced`, `hooks-automation`, `pair-programming`,
  `verification-quality`, `agent-teams-commandcode`.
- Load a skill when the task matches its description; don't dump all of them into context.

## Hooks (in `.commandcode/settings.json` / `~/.commandcode/settings.json`)

Expect Ruflo hooks to record activity (best-effort telemetry; they never block a tool call):

- `SessionStart`: session restore
- `PreToolUse` shell: pre-command tracking; `write|edit`: pre-edit tracking
- `PostToolUse` shell: post-command learning; `write|edit`: post-edit learning
- `Stop`: session end + summary

Command Code has no `UserPromptSubmit` / `SubagentStop` / `PreCompact` events, so automatic routing
context and automatic team advancement are not hooked — call `mcp__ruflo__hooks_route` manually to route
a task, and `team_on_stop` as described above. Hooks are skipped in plan mode.

## CLI fallback

When MCP is down:

```bash
{{TEAM_BUS_CMD}} <create|plan|spawn|send|inbox|status|on-stop|shutdown> --team <team> …
npx -y ruflo@latest memory search --query "…"
npx -y ruflo@latest memory store --key "…" --value "…" --namespace patterns
npx -y ruflo@latest swarm init --topology hierarchical --max-agents 8
npx -y ruflo@latest doctor
```

## Anti-patterns

- Waiting after `swarm start` for code to appear
- Calling Claude-only tools (`SendMessage`, Claude `Task` agent types as host APIs)
- Shared-tree parallel coders without worktrees (file races)
- Skipping memory_search / grounding on stack decisions
- Forgetting `team_on_stop` after a teammate finishes
- Creating docs in repo root or committing secrets
