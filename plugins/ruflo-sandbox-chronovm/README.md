# ruflo-sandbox-chronovm

An optional, removable ruflo plugin that defines a vendor-neutral `SandboxExecutionBackend` contract and ships
one adapter behind it for ChronoVM microVMs. Decision record:
[`ADR-492`](../../v3/docs/adr/ADR-492-pluggable-sandbox-execution-backend.md) (issue #5689).

The plugin is intentionally standalone:

- `.agents/skills/agent-sandbox/SKILL.md` is **not** modified; its E2B / Flow Nexus skill stays vendor-neutral.
- `chronovm` is **not** a root dependency or workspace. It is imported dynamically only when the adapter is
  used without an injected client.
- No hooks, MCP server, or background process are registered. The plugin is a library seam, an adapter, and a
  skill that documents the contract.

## Install

```
/plugin marketplace add ruvnet/ruflo
/plugin install ruflo-sandbox-chronovm@ruflo
```

To use the real ChronoVM adapter, install the optional SDK in the consuming project (`chronovm` >= 0.4.11,
which declares Node >= 22) or inject your own client. The adapter itself has no non-Node-20 syntax, so its
offline tests and contract validation run on Node 20.

## Contract

`src/backend.mjs` exports the contract validator and error type:

- `SANDBOX_BACKEND_METHODS` - `create`, `exec`, `checkpoint`, `fork`, `sleep`, `wake`, `destroy`
- `assertSandboxBackend(value)` - throws `INVALID_BACKEND` when the shape is incomplete
- `inspectSandboxBackend(value)` / `isSandboxExecutionBackend(value)` - non-throwing checks
- `SandboxBackendError` - carries stable `code`, optional `provider`, and optional `cause`

The full TypeScript-style declaration is in ADR-492 section 2.2. Runtime rules:

- ids are opaque;
- optional fields are omitted when the provider did not report them;
- unsupported capabilities throw `UNSUPPORTED` rather than returning fake data;
- no credentials travel through the interface or its metadata.

## ChronoVM adapter

`src/index.mjs` exports `ChronoVMSandboxBackend` and `createChronoVMSandboxBackend(options)` from
`src/chronovm.mjs`.

```js
import { ChronoVMSandboxBackend } from './plugins/ruflo-sandbox-chronovm/src/index.mjs';

const backend = new ChronoVMSandboxBackend({
  clientOptions: { edgeApiKey: process.env.CHRONOVM_EDGE_API_KEY },
});

const sandbox = await backend.create({ template: 'coding-agent', vcpus: 2, memoryMiB: 512 });
const out = await backend.exec(sandbox.id, { command: 'uname -sr', timeoutSeconds: 30 });
const checkpoint = await backend.checkpoint(sandbox.id, { label: 'before-edit' });
const fork = await backend.fork(sandbox.id, { branch: 'explore', budgetPercent: 35 });
await backend.sleep(fork.sandbox.id);
await backend.wake(fork.sandbox.id);
await backend.destroy(fork.sandbox.id);
```

For offline tests or custom clients, inject `{ client }` or `{ importSdk }`:

```js
const backend = new ChronoVMSandboxBackend({ client: myFakeClient });
const backend2 = new ChronoVMSandboxBackend({
  clientOptions: { edgeApiKey: '...' },
  importSdk: () => import('chronovm'),
});
```

### Mapping (ChronoVM SDK 0.4.11)

| Contract method | SDK call | Notes |
| --- | --- | --- |
| `create` | `edge.sandbox(name, { template?, vcpus?, memMib? })` | Returns the sandbox `vmId` as an opaque handle id. |
| `exec` | `edge.exec(id, { cmd, idempotencyKey?, timeoutSecs? })` | Returns `ok` and `stdout`; `stderr`/`exitCode` only if the daemon envelope carries them. |
| `checkpoint` | `sandboxes.attach(id).turn_({ label, cmd: 'true' })` | SDK 0.4.11 has no standalone Edge checkpoint; this runs a checkpointed no-op turn. |
| `fork` | `vms.fork(id, branch, budgetPercent)` | Forks current state. `checkpointId` throws `UNSUPPORTED` (no checkpoint-addressed fork in the SDK). |
| `sleep` | `edge.sleep(id)` | Returns provider status and sleep metadata. |
| `wake` | `edge.wake(id)` | Returns provider status and wake metadata. |
| `destroy` | `edge.deleteSandbox(id)` | `ok: false` throws `CHRONOVM_DESTROY_FAILED`. |

### What is not done here

- No MCP server is registered. The provider's Streamable HTTP MCP endpoint (`https://chronovm.com/mcp`) and
  authentication are not contacted or managed by this plugin.
- No E2B, tmux, or direct KVM adapter is implemented; ADR-492 records their conceptual mappings and limits.
- Provider pricing (including idle sleep), isolation, fork latency, and live API behavior are not verified or
  guaranteed by ruflo.
- Live service tests are excluded; tests use fake clients and need no network or credentials.

## Verification

```bash
node --test plugins/ruflo-sandbox-chronovm/tests/backend.test.mjs
node --test plugins/ruflo-sandbox-chronovm/tests/chronovm.test.mjs
bash plugins/ruflo-sandbox-chronovm/scripts/smoke.sh
node scripts/audit-plugin-manifest.mjs --only ruflo-sandbox-chronovm
node scripts/audit-skill-frontmatter.mjs --only ruflo-sandbox-chronovm
node scripts/check-plugin-manifests.mjs
node scripts/smoke-all-plugins.mjs --only ruflo-sandbox-chronovm --skip-guard-probe
```

## Related

- Issue #5689 - proposal and questions answered by ADR-492
- `v3/docs/adr/ADR-442-console-sandbox-page-and-plugins-in-tools.md` - tmux sandbox and its honest limits
- `.agents/skills/agent-sandbox/SKILL.md` - existing E2B / Flow Nexus sandbox skill (unchanged)
