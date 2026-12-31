# Ruflo on Command Code

How to run Ruflo inside [Command Code](https://commandcode.ai/) after `ruflo init --commandcode`.

Ruflo is the ledger: memory, swarm records, team bus, learning hooks. Command Code is the executor:
it edits files, runs the shell, and spawns subagents with the built-in `agent` tool. After
`team_create` or `swarm_init`, keep working — those calls record coordination, they do not write the
feature.

## What `init --commandcode` writes

| Path | Purpose |
|------|---------|
| `.mcp.json` | Merges the project-scoped `ruflo` MCP server (pinned to this CLI's version) |
| `.commandcode/settings.json` | Merges the Ruflo hook set into `hooks` (`PreToolUse`, `PostToolUse`, `Stop`, `SessionStart`) |
| `.commandcode/ruflo/ruflo-hook.cjs` | Hook shim that understands Command Code's hook payloads |
| `.commandcode/agents/ruflo-{architect,coder,tester,reviewer}.md` | Custom subagents for Agent Teams |
| `.commandcode/skills/` | Ruflo core skills + `agent-teams-commandcode` |
| `.commandcode/ruflo-rules.md` | Host doctrine (tool map, MCP usage, team pipeline) |
| `AGENTS.md` (or `.commandcode/AGENTS.md`) | Imports `@.commandcode/ruflo-rules.md` so the doctrine loads as project memory |
| `scripts/grok-team-bus.mjs`, `scripts/grok-team-store.mjs` | Team bus CLI fallback (host-agnostic, same store as MCP `team_*` tools) |
| `docs/commandcode/README.md` | This guide |

`init --commandcode --commandcode-user` installs the same surface at user level (`~/.commandcode/`:
`mcp.json`, `settings.json`, `ruflo/ruflo-hook.cjs`, `agents/`, `skills/`, `ruflo-rules.md`, import in
`~/.commandcode/AGENTS.md`, `ruflo/scripts/`, `ruflo/docs/`), so every Command Code session on the
machine picks it up. Existing settings, MCP servers, memory files and unrelated hooks are preserved;
Ruflo-owned entries are replaced, not duplicated.

## Setup

From the project you want Command Code to work in:

```bash
# project-scoped surface
npx -y ruflo@latest init --commandcode

# preview without writing
npx -y ruflo@latest init --commandcode --dry-run

# overwrite edited agents/skills/rules
npx -y ruflo@latest init --commandcode --force

# also install user-level for every project on this machine
npx -y ruflo@latest init --commandcode --commandcode-user
```

**Android / Termux:** the published dependency graph declares `os: darwin,linux,win32` for
`@claude-flow/memory`, so `npx`/plain `npm install` fails with `EBADPLATFORM`, and npm bin shims
with `#!/usr/bin/env node` need termux-exec. Install globally with:

```bash
npm install -g ruflo --force
```

On Android, `init --commandcode` detects the global install and writes an absolute
`node <...>/bin/cli.js mcp start` server command (the ephemeral `_npx` cache is never used), and
the hook shim launches JS bin entrypoints through `node` instead of relying on `/usr/bin/env`.

Then start `cmd` in the project:

1. Trust the folder when Command Code asks. Project `.mcp.json` servers and project hooks only run
   for trusted folders; user-level `~/.commandcode` files always run.
2. Confirm the MCP server: `/mcp` in a session (or `cmd mcp list`); the server is named `ruflo`
   and its tools appear as `mcp__ruflo__<tool>` (for example `mcp__ruflo__memory_search`).
3. Confirm the surface: `/skills` shows the Ruflo skills, `/agents` lists `ruflo-architect`,
   `ruflo-coder`, `ruflo-tester`, `ruflo-reviewer`.

`--commandcode-user` registers the server in `~/.commandcode/mcp.json` (user scope), so no project
trust prompt is needed for MCP.

## Using it in a session

- **Memory**: `mcp__ruflo__memory_search` before non-trivial work, `mcp__ruflo__memory_store` after a
  success (namespace `patterns` or `team:<team>`).
- **Agent Teams**: the `agent-teams-commandcode` skill walks through the pipeline. In short:

```bash
node scripts/grok-team-bus.mjs create --name feature-x --host commandcode --topology hierarchical
node scripts/grok-team-bus.mjs plan --team feature-x --steps '["architect","developer","tester","reviewer"]'
node scripts/grok-team-bus.mjs spawn --team feature-x --agent architect --role architect \
  --prompt "Design the feature." --next developer
```

The `spawn` output includes `spawnPlan.host.commandcode.args`:
`{ subagent_type, description, prompt, run_in_background: true }` — pass those to Command Code's
`agent` tool. Only the lead spawns (subagent nesting depth is 1). Because Command Code has no
`SubagentStop` hook, the lead calls `mcp__ruflo__team_on_stop` (or `on-stop` via the CLI) after a
teammate reports back to advance the plan.

## Hooks

`.commandcode/settings.json` receives these Ruflo entries (all best-effort, never blocking):

| Event | Matcher | Shim subcommand |
|-------|---------|-----------------|
| `PreToolUse` | `shell` | `modify-bash` |
| `PreToolUse` | `write\|edit` | `modify-file` |
| `PostToolUse` | `shell` | `post-command` |
| `PostToolUse` | `write\|edit` | `post-edit` |
| `Stop` | — | `session-end --generate-summary true --persist-state true --export-metrics true` |
| `SessionStart` | — | `session-restore` |

The shim (`ruflo-hook.cjs`) recognizes Command Code's payloads (`tool_display_name`
`SHELL`/`READ`/`WRITE`/`EDIT`, canonical `tool_name`s, string `tool_response`,
`COMMANDCODE_PROJECT_DIR` / `COMMANDCODE_SESSION_ID`) and emits an empty stdout for `PreToolUse`
(Command Code reads that as "no objection"; the Cursor-shaped `{"permission":"allow"}` is reserved
for Claude Code/Cursor).

## Limits and notes

- **Hook events**: Command Code supports `PreToolUse`, `PostToolUse`, `Stop`, `SessionStart` only.
  There is no `UserPromptSubmit` (automatic route context), `SubagentStop` (automatic team plan
  advancement), or `PreCompact`. Call `mcp__ruflo__hooks_route` manually for routing, and
  `team_on_stop` after teammates finish.
- **Exit codes**: `PostToolUse` gives tool output as a string with no exit code, so `post-command`
  recording treats the run as successful (best-effort telemetry).
- **Plan mode**: Command Code skips hooks in plan mode; project hooks/MCP servers also require
  folder trust.
- **MCP launch**: from a source checkout the server entry points at that checkout's
  `bin/cli.js mcp start` — rebuild it before use, or re-run init from a published release.
- **Subagent depth**: only the lead spawns; children cannot call `agent` / `agent_output`.
- **Team bus script name**: the CLI keeps the historical `grok-team-bus.mjs` filename — it is
  host-agnostic and shares `.claude-flow/teams/` with the MCP `team_*` tools.

Security: like every Ruflo host, the hooks and MCP server run with your account's permissions.
Review `.commandcode/settings.json` and `.mcp.json` before committing them.
