# Security review

Reviewed the Ruflo entry point changes and the new Node package. The review covers credential handling, provider requests, billing selection and local execution. It does not certify the wider monorepo, identity providers or deployment environment.

| Threat | Control and regression coverage | Remaining responsibility |
| :--- | :--- | :--- |
| Wrong payer after provider denial | One provider per client, strict request fields, explicit Claude profile and billing policy. Gateway and CLI tests set ambient API key canaries. | Only the trusted application may choose the client and tenant. Confirm actual charges in the provider console. |
| Callback substitution or replay | ChatGPT loopback Host, path, random state, PKCE, nonce, pinned issuer and JWKS, signature, audience, subject and expiry. Claude PAR, state, issuer, callback URL and one use transaction. Provider tests exercise invalid grants. | Bind Claude transactions to authenticated tenant sessions. Never log the callback or assertion. |
| Credential theft or rotation race | POSIX file ownership, 0700 directory, 0600 atomic writes, no final symlinks, one rotation lock. Reject replayed refresh credentials. Logout clears local tokens if remote revocation fails. | These files are plain text. Use a trusted private home and encrypted disk. Processes running as the user can read them. Protect backups and verify revocation. |
| Excess authority in the CLI | Only a customer access token reaches the Claude client. Refresh and unlink require backend assertions. Login refuses redirected stderr. Prompts use stdin. | Trust Node startup, installation path, OS environment and terminal. Never distribute an operator credential. Scope environment injection to one process. |
| Prompt disclosure to remote services | Pinned HTTPS destinations and redirect rejection. Loopback uses a fixed IPv4 address without a proxy agent or credential headers. Local tests include remote aliases and redirects. | Trust the local daemon. Disable cloud features and restrict its egress. Do not give agents unrestricted shell access to credentials. |
| Truncation, resource use or injection | Limit prompt bytes, decoded response sizes and network time. Require a complete ChatGPT event stream. Return JSON and fixed errors. Never evaluate output. | A timeout cannot undo inference. Apply provider limits and concurrency controls. Treat all returned text as untrusted. |

## Review outcomes

Review identified three missing guards. Regression tests first reproduced acceptance of an unchanged ChatGPT refresh token, ordinary Claude API key input and redirected authorization URLs. The implementation now rejects each case. Cancellation unwinds interactive login and releases the lock. A forced process kill may require manual lock recovery.

The focused Ruflo 3.25.6 deep scan reported no findings. Secret detection initially flagged synthetic test data. After switching to generated fixtures and identifying the deliberately rejected key prefix separately, the scanner reported zero secrets across 12 code files. No runtime dependencies were added. These are scoped static checks, with no live account validation or full dependency advisory sweep.

## Release gates

1. Run the offline suite and the type checks in the package README. Confirm package contents include the implementation and declarations and exclude fixtures.
2. Test ChatGPT consent and revocation on a POSIX machine using an eligible account. Verify the app limit applies to that registration.
3. Test the Claude beta with an approved organization and a capped test customer. Verify one charge, a rejected mismatched profile, renewal and unlink. Never retry ambiguous refresh responses.
4. Run Ollama with actual weights and blocked outbound network. Confirm only the local daemon sees the prompt.
5. Recheck [OpenAI session requirements](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions) and [Claude OAuth contracts](https://platform.claude.com/docs/en/manage-claude/oauth-apps/endpoints-and-parameters) before enabling either preview broadly.
