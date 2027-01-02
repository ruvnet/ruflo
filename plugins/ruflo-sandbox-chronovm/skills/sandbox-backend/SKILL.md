---
name: sandbox-backend
description: Use the vendor-neutral SandboxExecutionBackend contract to create, exec in, checkpoint, fork, sleep, wake, and destroy isolated agent sandboxes. Includes an optional ChronoVM adapter loaded dynamically behind the same contract (ADR-492).
allowed-tools: Bash Read Write Edit
---

# Sandbox Backend

This plugin provides a vendor-neutral `SandboxExecutionBackend` contract and one optional adapter for
ChronoVM. It is not an MCP server and does not edit the existing `agent-sandbox` skill. See
`v3/docs/adr/ADR-492-pluggable-sandbox-execution-backend.md` for the decision record.

## Contract

Any backend implements these seven async operations plus a non-empty `provider` string:

| Operation | Purpose | ChronoVM mapping |
| --- | --- | --- |
| `create(options)` | Start a sandbox; returns `{ id, provider, template?, status?, metadata? }` | `edge.sandbox(name, { template, vcpus, memMib })` |
| `exec(id, request)` | Run `request.command`; returns `{ ok, stdout, stderr?, exitCode?, metadata? }` | `edge.exec(id, { cmd, idempotencyKey?, timeoutSecs? })` |
| `checkpoint(id, options)` | Capture a provider-scoped checkpoint reference | `sandboxes.attach(id).turn_({ label, cmd: 'true' })` |
| `fork(id, options)` | Create a child sandbox from current state | `vms.fork(id, branch, budgetPercent)` |
| `sleep(id)` | Park idle state; returns a lifecycle result | `edge.sleep(id)` |
| `wake(id)` | Restore a parked sandbox; returns a lifecycle result | `edge.wake(id)` |
| `destroy(id)` | Stop and remove the sandbox; returns a lifecycle result | `edge.deleteSandbox(id)` |

Use `assertSandboxBackend(value)` before passing an unknown object into orchestration code. Use
`isSandboxExecutionBackend(value)` for a boolean check. Errors are `SandboxBackendError` instances with a
stable `code` such as `INVALID_ARGUMENT`, `UNSUPPORTED`, or `CHRONOVM_SDK_MISSING`.

## Using the optional ChronoVM adapter

The `chronovm` package is not a ruflo dependency. Either pass a configured client or let the adapter import
`chronovm` lazily. Never write credentials into files or prompts; read them from the environment and pass them
as client options.

```js
import { ChronoVMSandboxBackend } from './plugins/ruflo-sandbox-chronovm/src/index.mjs';

const backend = new ChronoVMSandboxBackend({
  clientOptions: { edgeApiKey: process.env.CHRONOVM_EDGE_API_KEY },
});
const sandbox = await backend.create({ template: 'coding-agent', vcpus: 2, memoryMiB: 512 });
const result = await backend.exec(sandbox.id, { command: 'uname -sr', timeoutSeconds: 30 });
const checkpoint = await backend.checkpoint(sandbox.id, { label: 'before-edit' });
const fork = await backend.fork(sandbox.id, { branch: 'explore', budgetPercent: 35 });
await backend.sleep(fork.sandbox.id);
await backend.wake(fork.sandbox.id);
await backend.destroy(fork.sandbox.id);
```

## Provider limits to state honestly

- ChronoVM `checkpoint` is a checkpointed turn running `true`, not a history-free snapshot.
- ChronoVM `fork` forks the current state via `vms.fork`; it is not checkpoint-addressed. Passing
  `checkpointId` throws `UNSUPPORTED`.
- `stderr` and `exitCode` are present only when the provider daemon envelope reports them.
- Sleep/wake pricing and actual CoW/fork performance are provider properties; ruflo does not verify them.
- E2B, tmux, and direct KVM mappings are documented in ADR-492 but not implemented by this plugin.

## Verify

Run the offline tests:

```bash
node --test plugins/ruflo-sandbox-chronovm/tests/backend.test.mjs
node --test plugins/ruflo-sandbox-chronovm/tests/chronovm.test.mjs
bash plugins/ruflo-sandbox-chronovm/scripts/smoke.sh
```
