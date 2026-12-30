---
name: federation
description: Manage cross-installation agent federation
---
$ARGUMENTS
Manage federation peers, trust, and audit logs. Parse subcommand from $ARGUMENTS.

Usage: /federation <subcommand> [options]

Subcommands:
- `init` -- Generate keypair and initialize federation
- `join <endpoint>` -- Connect to a federation peer
- `leave` -- Leave the federation gracefully
- `peers` -- List known peers with trust levels
- `send` -- Unavailable in the standalone 1.0.8 CLI. The budget controls below apply to integrations that support sending.
- `status` -- Show federation health, sessions, metrics
- `audit [--compliance hipaa|soc2|gdpr] [--since DATE]` -- Query audit logs
- `trust <node-id> [--review]` -- View trust score breakdown
- `config [--pii-policy PATH]` -- Configure PII policies and compliance mode

Budget options for `send` (all optional, ADR-097 Phase 1; defaults preserve legacy unbounded behavior except `maxHops` floors at 8 to defang recursion):
- `--max-hops N` -- max hop chain length (default `8`, `0` disallows remote delegation)
- `--max-tokens N` -- cumulative token cap across the hop chain (default unbounded)
- `--max-usd N` -- cumulative USD cap across the hop chain (default unbounded)
- `--hop-count N` -- starting hop count (default `0`; pass-through when re-forwarding)
- `--spent-tokens N` / `--spent-usd N` -- caller-reported usage from previous legs

Errors return constant strings (`HOP_LIMIT_EXCEEDED`, `BUDGET_EXCEEDED`, `INVALID_BUDGET`) with no remaining-budget echo.

Steps by subcommand:

**init**: `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation init`
**join**: `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation join ENDPOINT`
**leave**: `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation leave`
**peers**: `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation peers`
**send**: Explain that the standalone 1.0.8 CLI has no `send` subcommand.
**status**: `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation status`
**audit**: `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation audit --since DATE`. Omit `--since DATE` when no start date was given. For compliance filtering, follow the [audit skill](../skills/federation-audit/SKILL.md).
**trust**: `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation trust NODE_ID --review`
**config**: `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation config --pii-policy PATH`
