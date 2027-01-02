# Ruflo AI Auth decisions

Status for all three decisions is proposed for review. Scope is the local Ruflo CLI and the Node SDK.

## ADR 1. Select a payer at client creation

The existing Cognitum identity command and automatic model router serve different purposes. If an agent could choose a fallback after a denial, one prompt could spend from a second account or cross a data boundary.

Bind one provider to each client. Reject overrides and unrecognized fields. Emit the chosen billing route on success. Keep credentials outside prompts, model settings and project configuration. Never retry or switch providers automatically. A new request needs an explicit decision by the caller.

The new command runs before ordinary CLI project startup, with a fixed import relative to the CLI. The nested package is also exposed as `@claude-flow/cli/ai-auth`. This keeps the release train independent of a new registry publication. It adds a separate command to maintain. Existing agent runs continue unchanged.

Acceptance requires refusal tests, JSON output, no unexpected second call and unchanged version behavior at all three entry points.

## ADR 2. Keep the two grants distinct

OpenAI authorizes plan usage separately from identity. Use [local dynamic registration](https://developers.openai.com/siwc/token-sharing-open-source/sign-in), PKCE, a stable host ID and an issued client ID for each profile. Require verified identity and plan scopes before storage. Retain the subject for account binding. Omit the optional ID token hint to avoid placing identity material in terminal URLs. A returning user may see the account picker. Serialize rotation with a private lock. Use only the public [model catalog and Responses API](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) with [preview restrictions](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations).

Claude requires [organization approval](https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing). Offer backend helpers for pushed authorization requests, PKCE exchange, optional rotation and exact connection revocation. Use [customer credentials](https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing/credential-for-each-customer) with the linked profile and explicit billing policy. Keep service credentials out of inference. A backend must provide secure storage, assertion issuance and tenant authorization. A personal subscription login cannot establish linked billing.

Acceptance requires signed identity checks, denied scopes, interrupted streams, wrong callbacks, grant rotation, unlink confirmation and tests that inspect the outgoing payer.

## ADR 3. Restrict local inference to a trusted loopback service

Use the [Ollama generate endpoint](https://docs.ollama.com/api/generate) with installed model checks and a fixed IP. Do not accept URL overrides, redirect responses, proxy agents, cloud names or known remote aliases. Use a port to support isolated installations. No download or new native dependency is required.

The daemon remains trusted. Enforce [local only mode](https://docs.ollama.com/faq) and network isolation on the daemon for sensitive workloads. The installed model check and generation are separate requests. An independently controlled daemon can change between them.

Acceptance requires an installed local model entry, no authorization headers, bounded responses, abort support and no prompt POST when preflight fails.

## Rollback

Disable callers and revert the feature commit. Existing configuration and Cognitum credentials require no migration. Before removing the command, sign out each ChatGPT profile and revoke each Claude connection through the operator. Removing files alone cannot invalidate a remote grant.
