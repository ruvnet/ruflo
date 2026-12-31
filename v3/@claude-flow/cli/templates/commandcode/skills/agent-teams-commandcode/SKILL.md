---
name: agent-teams-commandcode
description: >
  Run Ruflo named Agent Teams on Command Code using the host-agnostic team bus
  (MCP team_* tools or scripts/grok-team-bus.mjs). Use when coordinating multi-agent
  pipelines, feature development with architect -> coder -> tester -> reviewer, or
  replacing Claude SendMessage on Command Code.
---

# Agent Teams on Command Code

Command Code has no Claude `SendMessage` / `Task` teammate tools. Spawn subagents with the built-in
`agent` tool (`.commandcode/agents/ruflo-*.md` or built-ins `explore` / `plan` / `general`) and
coordinate through the Ruflo team bus.

## Preferred: Ruflo MCP tools

When the `ruflo` MCP server is connected, tools appear as `mcp__ruflo__<tool>`:

| Tool | Purpose |
|------|---------|
| `mcp__ruflo__team_create` | Create team + topology (`host: "commandcode"`) |
| `mcp__ruflo__team_plan` | Ordered pipeline steps |
| `mcp__ruflo__team_spawn` | Register agent; returns a spawn plan |
| `mcp__ruflo__team_send` / `mcp__ruflo__team_broadcast` | Handoff messages |
| `mcp__ruflo__team_inbox` | Drain/peek mailbox |
| `mcp__ruflo__team_status` / `mcp__ruflo__team_on_stop` / `mcp__ruflo__team_shutdown` | Lifecycle |

Start a team with `host: "commandcode"` so the spawn plan carries `host.commandcode`.

## Spawn contract

`mcp__ruflo__team_spawn` returns `spawnPlan`. Call the Command Code **`agent`** tool with the
arguments under `spawnPlan.host.commandcode.args`:

```
agent({
  description: spawnPlan.host.commandcode.args.description,   // "<role>:<agent>@<team>"
  prompt: spawnPlan.host.commandcode.args.prompt,
  subagent_type: spawnPlan.host.commandcode.args.subagent_type, // ruflo-architect / ruflo-coder / ruflo-tester / ruflo-reviewer / explore / general
  run_in_background: true,
})
```

- `description` is `<role>:<agent>@<team>` — keep it unchanged so the bus can resolve the teammate.
- **Nesting depth is 1**: a teammate cannot call `agent` or `agent_output`; only the lead spawns.
- `run_in_background: true` detaches the run; collect the result with `agent_output` (wait/status) or
  let Command Code deliver it automatically when the run finishes.
- **No `SubagentStop` hook in Command Code.** After a teammate reports back, the lead calls
  `mcp__ruflo__team_on_stop` (or the CLI `on-stop`) for that agent to advance the plan, then spawns
  the next step.

If the MCP server is an older release and `spawnPlan.host.commandcode` is absent, use the project-local
CLI fallback below (it returns `host.commandcode`) or map the role yourself:
researcher → `explore`, architect → `ruflo-architect`, developer/coder → `ruflo-coder`,
tester → `ruflo-tester`, reviewer → `ruflo-reviewer`, coordinator → `general`.

## Quick start (CLI fallback)

```bash
# 1. Create team (host=commandcode)
node scripts/grok-team-bus.mjs create --name feature-x --host commandcode --topology hierarchical

# 2. Register plan
node scripts/grok-team-bus.mjs plan --team feature-x \
  --steps '["architect","developer","tester","reviewer"]'

# 3. Register agents (each prints spawnPlan with host.commandcode.args)
node scripts/grok-team-bus.mjs spawn --team feature-x --agent architect --role architect \
  --prompt "Design <feature>. Handoff to developer." --next developer
node scripts/grok-team-bus.mjs spawn --team feature-x --agent developer --role developer \
  --prompt "Implement from architect design." --next tester
node scripts/grok-team-bus.mjs spawn --team feature-x --agent tester --role tester \
  --prompt "Test implementation." --next reviewer
node scripts/grok-team-bus.mjs spawn --team feature-x --agent reviewer --role reviewer \
  --prompt "Review code and tests."
```

Then pass each `spawnPlan.host.commandcode.args` to `agent` in one message
(`run_in_background: true` for every teammate), and advance the plan with:

```bash
node scripts/grok-team-bus.mjs on-stop --team feature-x --agent architect
```

## Defaults

| Role | Tools | Worktree |
|------|-------|----------|
| architect / reviewer | read-only (no write/edit) | `none` |
| developer / tester | full tools | call `enter_worktree` when available |

## Messaging

```bash
node scripts/grok-team-bus.mjs send --team feature-x --to developer \
  --from architect --summary "design" --message "..."
node scripts/grok-team-bus.mjs inbox --team feature-x --agent developer
node scripts/grok-team-bus.mjs status --team feature-x
```

## Also use Ruflo MCP when live

- `mcp__ruflo__memory_search` / `mcp__ruflo__memory_store` with namespace `team:feature-x` or `patterns`
- `mcp__ruflo__swarm_init` for coordination records (then **you** still execute)

## Anti-patterns

- Waiting for `swarm_init` / `team_create` to write code
- Inventing Claude `SendMessage` / `Task`
- Child agents calling `agent` (depth limit is 1)
- Forgetting `team_on_stop` after a teammate finishes (the plan will not advance)
- Parallel coders on the same tree without worktrees
