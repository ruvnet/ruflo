# @ruvnet/ai-auth

Choose one provider and billing source per Ruflo client. Node 20.3 or newer, ESM, no runtime dependencies. This is a single turn text interface. The command does not change `ruflo auth`, agent routing, or the default model for any other command.

| Provider | Authority | Result field `billing` |
| :--- | :--- | :--- |
| `chatgpt` | Eligible ChatGPT user grants direct plan usage to a local OSS client | `chatgpt-plan` |
| `claude` | Authorized Claude Platform organization links billing to its customer profile | `claude-linked` |
| `local` | Installed model on a trusted local Ollama server | `local` |

The field identifies the requested route. Verify charges with the provider. There is no automatic retry, provider switch, or API key fallback. A timeout can still incur usage. Model output is untrusted text.

## From a checkout

Use `node v3/@claude-flow/cli/bin/cli.js` in place of `ruflo` until a release containing this change is installed. Run `ruflo ai-auth --help`. The same implementation ships with the CLI and can be packed independently from this directory. Import from `@claude-flow/cli/ai-auth` or install the local package with `npm install /absolute/path/to/cli/bin/ai-auth`. A separate registry release is unnecessary.

Pipe UTF8 input up to 64 KiB. Success writes one JSON value to stdout. Errors go to stderr with exit code 1. Claude and local generation default to 512 output tokens with a range of 1 to 8192. The SDK accepts an AbortSignal and a timeoutMs from 1 to 120000 for generation.

## Local inference

Start your own Ollama server with `OLLAMA_NO_CLOUD=1` in its environment, then choose a locally installed model from `ollama list`. The CLI uses 127.0.0.1 on port 11434. Set `RUFLO_OLLAMA_PORT` only for a trusted instance. Nothing downloads a model for you.

```sh
printf '%s' 'Reply with pong' | ruflo ai-auth generate local --model "$LOCAL_MODEL" --max-tokens 32
```

```js
import { createAIAuth } from '@ruvnet/ai-auth';
const local = createAIAuth({ provider: 'local' });
const result = await local.generate({
  model: process.env.LOCAL_MODEL, prompt: 'Reply with pong', maxTokens: 32,
});
console.log(result.text);
```

## ChatGPT plan usage

Run on a POSIX machine where you control the home directory and can access a browser. Set `RUFLO_CHATGPT_ACCOUNT` to a distinct local name for each account and workspace. It defaults to `default`. Use a private terminal. Open the printed URL on that machine and approve plan usage. Login requires a TTY on stderr. Select a returned slug for `PLAN_MODEL`.

```sh
ruflo ai-auth login chatgpt
ruflo ai-auth models chatgpt
printf '%s' 'Reply with pong' | ruflo ai-auth generate chatgpt --model "$PLAN_MODEL"
ruflo ai-auth logout chatgpt
```

Set the app limit and review credit permissions in [ChatGPT Usage](https://chatgpt.com/#settings/Usage). The preview rejects output token caps. It requires streaming and disables storage on the Responses request. Ruflo returns text after a complete stream. Login grants no access to ChatGPT conversation history. For a commercial or remotely hosted integration, check [OpenAI eligibility](https://developers.openai.com/siwc/token-sharing-open-source) before deployment.

The SDK accepts `{provider:'chatgpt', account, onAuthorize}`. Open the URL passed to `onAuthorize` in the user's browser without logging it. Await `login()`, `models()`, `generate({model,prompt})` and `logout()` as needed. Private files in `~/.ruflo-ai-auth` retain host and registration metadata across logout. Logout clears local credentials even when remote revocation cannot be confirmed. In that case disconnect Ruflo in ChatGPT settings. After a hard crash, verify all processes using this directory have stopped before removing **only** the stale `chatgpt.lock`.

## Claude linked billing

An operator configures the [Linked Billing beta](https://platform.claude.com/docs/en/manage-claude/oauth-apps/linked-billing/set-up-your-app), including an operator service account, default workspace, trusted client assertion issuer, registered redirect and one preprovisioned user profile per customer. A customer Admin or Billing member approves the link and can set a spend cap. This uses their Platform billing. A personal Claude subscription does not cover these requests.

Keep linking in your trusted backend. Bind the transaction to the signed in tenant and session. The example assumes `session` is private server memory and `vault` is your encrypted credential store. Use session affinity for the callback. Never serialize the transaction to the browser.

```js
import { beginClaudeLink, createAIAuth, refreshClaudeLink, revokeClaudeLink } from '@ruvnet/ai-auth';

// Supply a fresh assertion for each OAuth call from your registered identity provider.
const operator = { clientId, getClientAssertion };
const link = await beginClaudeLink({
  ...operator, userProfileId: tenant.profileId, redirectUri, offlineAccess: true,
});
session.pending = { tenantId: tenant.id, link };
// Redirect the customer to link.approvalUrl. On return, reconstruct the URL
// using the registered origin and the received callback path and query.
const pending = session.pending;
delete session.pending;
if (pending?.tenantId !== tenant.id) throw new Error('Wrong session');
const grant = await pending.link.finish(callbackUrl);
await vault.save(tenant.id, grant);

// Give the generator only the short lived fields from this tenant's grant.
const { userProfileId, accessToken, expiresAt } = grant;
const client = createAIAuth({ provider: 'claude', userProfileId, accessToken, expiresAt });
await client.generate({ model, prompt, maxTokens: 128 });
```

Omit `offlineAccess` for one session. For renewable access, enable Offline access in Claude Console and obtain explicit approval. The operator must serialize every refresh across processes. Inside a tenant lock, read the current grant, call `refreshClaudeLink({...operator, userProfileId, connectionId, refreshToken})` once and atomically save the full replacement before use. Times are Unix milliseconds. Disable proxy retries. Replaying a used refresh token can revoke the connection. If persistence or rotation is uncertain, stop and relink. To disconnect, stop new requests, call `revokeClaudeLink({...operator, connectionId})` for the stored connection, confirm success and remove stored credentials.

For CLI use, have a trusted launcher inject only `RUFLO_CLAUDE_ACCESS_TOKEN` and `RUFLO_CLAUDE_USER_PROFILE_ID` into the Ruflo process for one tenant. Keep assertions and refresh tokens on the backend.

```sh
printf '%s' 'Reply with pong' | ruflo ai-auth generate claude --model "$CLAUDE_MODEL" --max-tokens 32
```

## Verification

Run `npm test` here from a source checkout on POSIX, or `npm run test:ai-auth` in the parent CLI package. Run `tsc --noEmit --strict --target es2022 --module nodenext test/types.ts` for the public types. Tests use an ephemeral signing key, real loopback callbacks and HTTP, simulated cloud endpoints and a simulated Ollama server. No account is required.

Before rollout use test accounts with explicit consent. Run each example once. Confirm the ChatGPT app appears under Usage, the Claude charge goes to the linked test profile and local generation succeeds with outbound network blocked. Revoke each grant and repeat. Require a nonzero status with no second provider call. Live requests consume usage.

See [architecture decisions](docs/decisions.md) and the [security review](docs/security.md).
