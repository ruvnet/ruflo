---
name: federation-status
description: Show federation health — peers, sessions, trust levels, and message metrics. Use when the user asks "is federation healthy?", "show peers", "federation status", or wants to inspect cross-installation agent connectivity.
allowed-tools: Bash(npx *) mcp__plugin_ruflo-core_ruflo__memory_search Read
argument-hint: ""
---
Show the current state of the federation.

Tested with `@claude-flow/plugin-agent-federation@1.0.8`. Before running it, check the package source and tarball with `npm view @claude-flow/plugin-agent-federation@1.0.8 repository.url dist.tarball dist.integrity`.

Steps:
1. `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation status` -- overall health
2. `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation peers` -- list peers with trust levels
3. Summarize the reported health, active sessions, and known peers. Include message or redaction counts only if available.

Search memory for federation history:
`mcp__plugin_ruflo-core_ruflo__memory_search({ query: "federation peer trust", namespace: "federation" })`
