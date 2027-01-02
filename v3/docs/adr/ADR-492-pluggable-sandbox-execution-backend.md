# ADR 492: A pluggable sandbox execution backend and an optional ChronoVM adapter

Status: Proposed

Date: 2027-01-02

Builds on: ADR-442 (console sandbox page and its honest tmux limits), ADR-150 (optional, removable augmentations).

Related: issue #5689, `.agents/skills/agent-sandbox/SKILL.md` (the existing E2B / Flow Nexus sandbox skill).

## 1. Context

Issue #5689 proposes giving agents their own isolated Linux microVMs with Merkle CoW checkpoint/fork, a
Streamable HTTP MCP endpoint at `https://chronovm.com/mcp`, and sleep/wake parking. Two questions came with
the proposal:

1. Is this a standalone plugin under `plugins/`, or an optional backend added to
   `.agents/skills/agent-sandbox/SKILL.md`?
2. Should an ADR define a vendor-neutral `SandboxExecutionBackend` interface covering
   `create`, `exec`, `checkpoint`, `fork`, `sleep`, `wake`, and `destroy`?

Today ruflo has two unrelated sandbox surfaces. `.agents/skills/agent-sandbox/SKILL.md` is an E2B / Flow Nexus
skill that prescribes vendor-specific tool calls. The console's sandbox page owns throwaway `tmux` sessions and
is explicit that a tmux session is a separate shell, **not** a security boundary (ADR-442). There is no shared
contract a provider can implement and no way for a user to opt into a microVM provider without coupling core
ruflo to that provider.

ChronoVM publishes a zero-dependency TypeScript SDK (`chronovm` 0.4.11, Node >= 22) and an Edge API for managed
microVMs: `edge.sandbox()`, `edge.exec()`, `edge.sleep()`, `edge.wake()`, `edge.deleteSandbox()`, and low-level
`vms.fork()`. Its `Sandbox` also exposes per-turn checkpointing (`turn_`) and `rollback`. The SDK is not a ruflo
dependency and must stay optional.

## 2. Decision

### 2.1 Standalone optional plugin, not a change to the agent skill

Add `plugins/ruflo-sandbox-chronovm/` as an optional, removable marketplace plugin. Leave
`.agents/skills/agent-sandbox/SKILL.md` untouched and vendor-neutral: it remains the existing E2B / Flow Nexus
skill, and no vendor-specific instructions are inserted into it. The new plugin owns three things:

- the vendor-neutral `SandboxExecutionBackend` contract and its runtime validator (`src/backend.mjs`);
- one adapter for ChronoVM (`src/chronovm.mjs`) behind that contract;
- a skill (`skills/sandbox-backend/SKILL.md`) that teaches the neutral contract, with provider specifics kept
  in the adapter notes.

The plugin loads the optional `chronovm` SDK dynamically when no client is injected. Nothing in root
dependencies, workspaces, MCP registration, or existing skills changes. Installing the plugin is the opt-in;
removing it leaves the rest of ruflo untouched (ADR-150).

### 2.2 The shared interface: `SandboxExecutionBackend`

The canonical contract is defined in
`plugins/ruflo-sandbox-chronovm/src/backend.mjs` (with JSDoc types) and declared here:

```ts
export interface SandboxExecutionBackend {
  readonly provider: string;

  create(options?: SandboxCreateOptions): Promise<SandboxHandle>;
  exec(sandboxId: string, request: SandboxExecRequest): Promise<SandboxExecResult>;
  checkpoint(sandboxId: string, options?: SandboxCheckpointOptions): Promise<SandboxCheckpoint>;
  fork(sandboxId: string, options?: SandboxForkOptions): Promise<SandboxForkResult>;
  sleep(sandboxId: string): Promise<SandboxLifecycleResult>;
  wake(sandboxId: string): Promise<SandboxLifecycleResult>;
  destroy(sandboxId: string): Promise<SandboxLifecycleResult>;
}

export interface SandboxCreateOptions {
  template?: string;
  name?: string;
  vcpus?: number;
  memoryMiB?: number;
}

export interface SandboxHandle {
  id: string;
  provider: string;
  template?: string;
  status?: string;
  metadata?: Record<string, unknown>;
}

export interface SandboxExecRequest {
  command: string;
  timeoutSeconds?: number;
  idempotencyKey?: string;
}

export interface SandboxExecResult {
  ok: boolean;
  stdout: string;
  stderr?: string;
  exitCode?: number;
  metadata?: Record<string, unknown>;
}

export interface SandboxCheckpointOptions {
  label?: string;
}

export interface SandboxCheckpoint {
  id: string;
  sandboxId: string;
  merkleRoot?: string;
  turn?: number;
  metadata?: Record<string, unknown>;
}

export interface SandboxForkOptions {
  branch?: string;
  checkpointId?: string;
  budgetPercent?: number;
}

export interface SandboxForkResult {
  sandbox: SandboxHandle;
  parentId: string;
  branch?: string;
}

export interface SandboxLifecycleResult {
  id: string;
  provider: string;
  status: string;
  metadata?: Record<string, unknown>;
}
```

Contract rules:

- **Opaque ids.** A handle, checkpoint, or result `id` is opaque; callers pass it back and never parse it.
- **Honest optional fields.** Providers differ. A field the provider did not report stays absent instead of
  being fabricated; `ok` and `stdout` are always present on exec results.
- **Explicit unsupported operations.** A provider without a real implementation for an operation throws
  `SandboxBackendError` with code `UNSUPPORTED` rather than silently returning a fake checkpoint, fork, or
  success. `assertSandboxBackend()` checks the structural contract before use.
- **No hidden auth.** Credentials stay with the provider SDK or injected client; the interface carries no
  secrets and none are written into metadata.
- **Checkpoints and forks are provider-scoped.** The interface does not promise cross-provider checkpoint
  portability, bit-identical fork state, or a particular cost. Those remain properties of the provider
  implementation, documented per adapter.

### 2.3 Provider mappings

| Provider | `create` | `exec` | `checkpoint` / `fork` | `sleep` / `wake` | `destroy` | State |
| --- | --- | --- | --- | --- | --- | --- |
| **ChronoVM** (this plugin) | `edge.sandbox(name, { template, memMib, vcpus })` | `edge.exec(id, { cmd, idempotencyKey, timeoutSecs })` | `sandboxes.attach(id).turn_({ label, cmd: 'true' })` / `vms.fork(id, branch, budgetPercent)` | `edge.sleep(id)` / `edge.wake(id)` | `edge.deleteSandbox(id)` | **Implemented** against SDK 0.4.11; verified with fake clients only |
| **E2B / Flow Nexus** | Sandbox create with template | command exec | provider snapshot/fork if available; otherwise `UNSUPPORTED` | provider pause/resume if available | kill/delete | **Not implemented**; existing skill remains as-is |
| **Local `tmux`** | new prefixed session (ADR-442) | send-keys + capture-pane | none: local session has no native checkpoint/fork/sleep/wake, so `UNSUPPORTED` | none | kill-session | **Not implemented** as a plugin backend; remains in `ruflo-console` |
| **Direct KVM / libvirt** | future host-owned VM | future | future | future | future | **Not implemented** |

Only the ChronoVM row is implemented by this ADR. The table records how other providers would fit the same
contract; it is not a promise that they already do.

### 2.4 ChronoVM adapter: mapping and honest limits

`ChronoVMSandboxBackend` accepts an injected `client` (or `importSdk`) so tests and offline code never require
the optional SDK or a network. With no client and no `importSdk`, it lazily imports `chronovm` and constructs
`new ChronoVMClient(clientOptions)`.

Mapping in SDK 0.4.11:

- **`create`**: `edge.sandbox(options.name, { template?, vcpus?, memMib? })`. The returned `Sandbox.vmId`
  becomes `handle.id`; template, merkle root, fork time, and turn are reported when the SDK returns them.
- **`exec`**: `edge.exec(id, { cmd, idempotencyKey?, timeoutSecs? })`. Returns `ok` and `stdout`; `stderr` and
  `exitCode` are included only when present in the daemon envelope. There is no streaming exec in this version.
- **`checkpoint`**: SDK 0.4.11 exposes no standalone checkpoint method on the Edge `Sandbox`. The adapter uses
  a checkpointed turn, `turn_({ label, cmd: 'true' })` (the same approach as the SDK's Daytona compatibility
  adapter), and returns its `ckptId`, `merkleRoot`, and `turn`. This adds a turn to the sandbox history; it is
  not a zero-history snapshot.
- **`fork`**: `vms.fork(id, branch, budgetPercent)` performs a named branch fork from the current sandbox
  state. The SDK has no checkpoint-addressed fork, so passing `checkpointId` throws `UNSUPPORTED` rather than
  pretending the fork came from that checkpoint. CoW speed, branch limits, and budget behavior are provider
  properties and are not asserted by ruflo.
- **`sleep` / `wake`**: `edge.sleep(id)` and `edge.wake(id)`, returning provider-reported status and metadata
  (`sleepCkptId`, `merkleRoot`, `sleepMs`, `wakeMs`, fee/cost fields when reported). The provider advertises
  idle parking at `$0.00/hr`; ruflo does not enforce or verify billing.
- **`destroy`**: `edge.deleteSandbox(id)`; the adapter reports the provider status when given, otherwise
  `destroyed`.

What this plugin does **not** do:

- It does not register or expose an MCP server, and it does not call `https://chronovm.com/mcp` itself or
  manage GitHub/ChronoVM authentication. Callers install the optional SDK and pass credentials/client options
  themselves. The Streamable HTTP MCP endpoint remains the provider's surface, not a ruflo MCP integration.
- It does not claim isolation, pricing, or performance for any provider; those are provider guarantees.
- It does not implement E2B, tmux, or direct KVM adapters in this change.
- It does not modify `.agents/skills/agent-sandbox/SKILL.md` or install `chronovm` into root dependencies.

## 3. Verification

- `plugins/ruflo-sandbox-chronovm/tests/backend.test.mjs` checks the contract validator and error shape.
- `plugins/ruflo-sandbox-chronovm/tests/chronovm.test.mjs` exercises every adapter method against a fake
  ChronoVM client, including lazy SDK loading, exec field mapping, checkpoint failure, fork without and with
  `checkpointId`, lifecycle transitions, and destroy. No live server, credentials, or network are used.
- `plugins/ruflo-sandbox-chronovm/scripts/smoke.sh` pins the manifest, skill frontmatter, adapter contract,
  and runs the node test suite; `node scripts/smoke-all-plugins.mjs --only ruflo-sandbox-chronovm` runs it.

Not verified: a live ChronoVM server or cloud account, the provider's Streamable HTTP MCP endpoint, real
billing figures, live fork latency, SDK versions other than 0.4.11, Windows/macOS guest behavior, or any
other provider in the mapping table.

## 4. Alternatives considered

- **Add ChronoVM as an optional backend inside `.agents/skills/agent-sandbox/SKILL.md`.** Rejected: the skill
  is the vendor-neutral/E2B instruction surface, and adding one vendor's endpoints or tools there couples it
  to that vendor. A skill cannot enforce a runtime contract either; a plugin with a code seam can.
- **Put the interface and adapter in `ruflo-core` / CLI MCP tools immediately.** Rejected for this step:
  it makes a provider-specific SDK relevant to every ruflo install, contrary to ADR-150's optional,
  removable augmentation rule. A standalone plugin proves the seam first; promotion to core can happen if a
  second provider or shared orchestration needs it.
- **Provider-only adapter with no shared interface.** Rejected: swapping providers would leak into call sites
  and tests. The seven-method interface is small enough to keep adapter behavior comparable while still
  allowing explicit `UNSUPPORTED` for providers that lack a capability.
