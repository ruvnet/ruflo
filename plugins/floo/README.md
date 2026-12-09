# floo

Floo - build and run production web apps with your agent: hosting, Postgres, auth, scheduled jobs and storage, managed through MCP.

This plugin registers Floo's remote MCP server with Claude Code, so a Ruflo swarm can ship the apps it builds to production instead of stopping at a local prototype.

## Setup

Set your Floo API key in the environment before starting Claude Code:

```bash
export FLOO_KEY="your Floo API key"
```

OAuth sign-in is also supported by the Floo MCP server. See https://getfloo.com/docs/guides/mcp for setup details.

## MCP server

- Server name: `floo`
- Transport: Streamable HTTP (`type: "http"` in `.mcp.json`, modeled on `ruflo-x-gateway` and `ruflo-ai-team`)
- URL: `https://api.getfloo.com/mcp`
- Auth: `Authorization: Bearer ${FLOO_KEY}` header

The server exposes 40 tools, including `list_orgs`, `list_apps`, `create_app`, `plan_deploy`, `list_deploys`, `get_logs`, and `set_env_var`, plus sandbox tools.

## Install

```bash
claude --plugin-dir plugins/floo
```

Or install from the marketplace:

```
/plugin install floo@ruflo
```

## License

MIT
