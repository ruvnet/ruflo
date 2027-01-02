// @ts-check
/**
 * Optional ChronoVM adapter for the vendor-neutral SandboxExecutionBackend
 * contract (ADR-492).
 *
 * The `chronovm` package is not a ruflo dependency. Inject a client for tests
 * or offline use, or let the adapter lazily import the SDK. Everything this
 * adapter returns comes from SDK responses; fields the SDK does not report are
 * left absent. See ADR-492 section 2.4 for provider-specific limits.
 *
 * @typedef {import('./backend.mjs').SandboxExecutionBackend} SandboxExecutionBackend
 * @typedef {import('./backend.mjs').SandboxCreateOptions} SandboxCreateOptions
 * @typedef {import('./backend.mjs').SandboxHandle} SandboxHandle
 * @typedef {import('./backend.mjs').SandboxExecRequest} SandboxExecRequest
 * @typedef {import('./backend.mjs').SandboxExecResult} SandboxExecResult
 * @typedef {import('./backend.mjs').SandboxCheckpointOptions} SandboxCheckpointOptions
 * @typedef {import('./backend.mjs').SandboxCheckpoint} SandboxCheckpoint
 * @typedef {import('./backend.mjs').SandboxForkOptions} SandboxForkOptions
 * @typedef {import('./backend.mjs').SandboxForkResult} SandboxForkResult
 * @typedef {import('./backend.mjs').SandboxLifecycleResult} SandboxLifecycleResult
 */

import { SandboxBackendError } from './backend.mjs';

const PROVIDER = 'chronovm';

/**
 * @param {string} sandboxId
 * @returns {string}
 */
function requireSandboxId(sandboxId) {
  if (typeof sandboxId !== 'string' || sandboxId.trim() === '') {
    throw new SandboxBackendError('INVALID_ARGUMENT', 'sandboxId must be a non-empty string', {
      provider: PROVIDER,
    });
  }
  return sandboxId;
}

/**
 * @param {unknown} request
 * @returns {SandboxExecRequest}
 */
function requireExecRequest(request) {
  if (request === null || typeof request !== 'object') {
    throw new SandboxBackendError('INVALID_ARGUMENT', 'exec request must be an object with a command', {
      provider: PROVIDER,
    });
  }
  const candidate = /** @type {SandboxExecRequest} */ (request);
  if (typeof candidate.command !== 'string') {
    throw new SandboxBackendError('INVALID_ARGUMENT', 'exec request must include a string command', {
      provider: PROVIDER,
    });
  }
  return candidate;
}

/**
 * ChronoVM implementation of `SandboxExecutionBackend`.
 *
 * @implements {SandboxExecutionBackend}
 */
export class ChronoVMSandboxBackend {
  /**
   * @param {{
   *   client?: any,
   *   clientOptions?: Record<string, unknown>,
   *   importSdk?: () => Promise<any>,
   * }} [options]
   */
  constructor(options = {}) {
    /** @type {string} */
    this.provider = PROVIDER;
    /** @type {any} */
    this._client = options.client ?? null;
    /** @type {Record<string, unknown>} */
    this._clientOptions = options.clientOptions ?? {};
    /** @type {() => Promise<any>} */
    this._importSdk = options.importSdk ?? (() => import('chronovm'));
  }

  /**
   * @returns {Promise<any>}
   */
  async _getClient() {
    if (this._client) return this._client;
    /** @type {any} */
    let mod;
    try {
      mod = await this._importSdk();
    } catch (cause) {
      throw new SandboxBackendError(
        'CHRONOVM_SDK_MISSING',
        'ChronoVM SDK is unavailable. Install the optional `chronovm` package (>=0.4.11), pass a client, or pass importSdk to ChronoVMSandboxBackend.',
        { cause, provider: PROVIDER },
      );
    }
    const Client = mod?.ChronoVMClient ?? mod?.default;
    if (typeof Client !== 'function') {
      throw new SandboxBackendError(
        'CHRONOVM_SDK_INVALID',
        'chronovm module did not export ChronoVMClient',
        { provider: PROVIDER },
      );
    }
    this._client = new Client(this._clientOptions);
    return this._client;
  }

  /**
   * @param {any} client
   * @returns {any}
   */
  _edge(client) {
    const edge = client?.edge;
    if (!edge || typeof edge !== 'object') {
      throw new SandboxBackendError('CHRONOVM_CLIENT_INVALID', 'ChronoVM client has no edge API', {
        provider: PROVIDER,
      });
    }
    return edge;
  }

  /**
   * @param {SandboxCreateOptions} [options]
   * @returns {Promise<SandboxHandle>}
   */
  async create(options = {}) {
    const opts = options ?? {};
    const client = await this._getClient();
    const edge = this._edge(client);
    if (typeof edge.sandbox !== 'function') {
      throw new SandboxBackendError('CHRONOVM_CLIENT_INVALID', 'ChronoVM edge.sandbox is not available', {
        provider: PROVIDER,
      });
    }
    /** @type {Record<string, unknown>} */
    const createOptions = {};
    if (opts.template !== undefined) createOptions.template = opts.template;
    if (opts.vcpus !== undefined) createOptions.vcpus = opts.vcpus;
    if (opts.memoryMiB !== undefined) createOptions.memMib = opts.memoryMiB;
    const sandbox = await edge.sandbox(opts.name, createOptions);
    const id = typeof sandbox?.vmId === 'string' ? sandbox.vmId : '';
    if (!id) {
      throw new SandboxBackendError('CHRONOVM_CREATE_FAILED', 'ChronoVM did not return a sandbox vmId', {
        provider: PROVIDER,
      });
    }
    /** @type {Record<string, unknown>} */
    const metadata = {};
    if (typeof sandbox.merkleRoot === 'string' && sandbox.merkleRoot) metadata.merkleRoot = sandbox.merkleRoot;
    if (typeof sandbox.forkMs === 'number') metadata.forkMs = sandbox.forkMs;
    if (typeof sandbox.turn === 'number') metadata.turn = sandbox.turn;
    /** @type {SandboxHandle} */
    const handle = { id, provider: PROVIDER, status: 'running' };
    if (typeof sandbox.template === 'string' && sandbox.template) handle.template = sandbox.template;
    if (Object.keys(metadata).length > 0) handle.metadata = metadata;
    return handle;
  }

  /**
   * @param {string} sandboxId
   * @param {SandboxExecRequest} request
   * @returns {Promise<SandboxExecResult>}
   */
  async exec(sandboxId, request) {
    const id = requireSandboxId(sandboxId);
    const req = requireExecRequest(request);
    const client = await this._getClient();
    const edge = this._edge(client);
    if (typeof edge.exec !== 'function') {
      throw new SandboxBackendError('CHRONOVM_CLIENT_INVALID', 'ChronoVM edge.exec is not available', {
        provider: PROVIDER,
      });
    }
    /** @type {Record<string, unknown>} */
    const payload = { cmd: req.command };
    if (req.idempotencyKey !== undefined) payload.idempotencyKey = req.idempotencyKey;
    if (req.timeoutSeconds !== undefined) payload.timeoutSecs = req.timeoutSeconds;
    const result = await edge.exec(id, payload);
    const daemon = result?.daemon && typeof result.daemon === 'object' ? result.daemon : {};
    const stdout =
      typeof result?.stdout === 'string' && result.stdout.length > 0
        ? result.stdout
        : typeof daemon.clean_stdout === 'string'
          ? daemon.clean_stdout
          : typeof daemon.stdout === 'string'
            ? daemon.stdout
            : '';
    /** @type {SandboxExecResult} */
    const response = { ok: result?.ok === true, stdout };
    if (typeof daemon.stderr === 'string') response.stderr = daemon.stderr;
    if (typeof daemon.exit_code === 'number') response.exitCode = daemon.exit_code;
    /** @type {Record<string, unknown>} */
    const metadata = { vmId: typeof result?.vmId === 'string' ? result.vmId : id };
    if (Object.keys(daemon).length > 0) metadata.daemon = daemon;
    response.metadata = metadata;
    return response;
  }

  /**
   * Capture a checkpoint. SDK 0.4.11 has no standalone Edge checkpoint, so
   * this runs a checkpointed turn with the no-op `true` command, matching the
   * SDK's own Daytona compatibility adapter.
   *
   * @param {string} sandboxId
   * @param {SandboxCheckpointOptions} [options]
   * @returns {Promise<SandboxCheckpoint>}
   */
  async checkpoint(sandboxId, options = {}) {
    const id = requireSandboxId(sandboxId);
    const client = await this._getClient();
    const sandboxes = client?.sandboxes;
    if (!sandboxes || typeof sandboxes.attach !== 'function') {
      throw new SandboxBackendError(
        'CHRONOVM_CLIENT_INVALID',
        'ChronoVM client has no sandboxes.attach API',
        { provider: PROVIDER },
      );
    }
    const sandbox = sandboxes.attach(id);
    if (!sandbox || typeof sandbox.turn_ !== 'function') {
      throw new SandboxBackendError(
        'CHRONOVM_CLIENT_INVALID',
        'ChronoVM sandbox has no turn_ API',
        { provider: PROVIDER },
      );
    }
    const label =
      typeof options?.label === 'string' && options.label.trim() !== '' ? options.label : 'checkpoint';
    const result = await sandbox.turn_({ label, cmd: 'true' });
    if (!result || result.ok === false) {
      throw new SandboxBackendError('CHRONOVM_CHECKPOINT_FAILED', 'ChronoVM checkpoint turn failed', {
        provider: PROVIDER,
      });
    }
    const checkpointId = typeof result.ckptId === 'string' ? result.ckptId : '';
    if (!checkpointId) {
      throw new SandboxBackendError(
        'CHRONOVM_CHECKPOINT_FAILED',
        'ChronoVM did not return a checkpoint id',
        { provider: PROVIDER },
      );
    }
    /** @type {SandboxCheckpoint} */
    const checkpoint = { id: checkpointId, sandboxId: id };
    if (typeof result.merkleRoot === 'string' && result.merkleRoot) checkpoint.merkleRoot = result.merkleRoot;
    if (typeof result.turn === 'number') checkpoint.turn = result.turn;
    /** @type {Record<string, unknown>} */
    const metadata = {};
    if (typeof result.wallMs === 'number') metadata.wallMs = result.wallMs;
    if (result.autoResumed === true) metadata.autoResumed = true;
    if (Object.keys(metadata).length > 0) checkpoint.metadata = metadata;
    return checkpoint;
  }

  /**
   * Fork the current sandbox state into a named branch. Passing `checkpointId`
   * is rejected with `UNSUPPORTED` because SDK 0.4.11 has no
   * checkpoint-addressed fork.
   *
   * @param {string} sandboxId
   * @param {SandboxForkOptions} [options]
   * @returns {Promise<SandboxForkResult>}
   */
  async fork(sandboxId, options = {}) {
    const id = requireSandboxId(sandboxId);
    const opts = options ?? {};
    if (opts.checkpointId != null) {
      throw new SandboxBackendError(
        'UNSUPPORTED',
        'ChronoVM SDK 0.4.11 forks the current sandbox state via vms.fork; checkpoint-addressed fork is not exposed.',
        { provider: PROVIDER },
      );
    }
    const client = await this._getClient();
    const vms = client?.vms;
    if (!vms || typeof vms.fork !== 'function') {
      throw new SandboxBackendError('CHRONOVM_CLIENT_INVALID', 'ChronoVM client has no vms.fork API', {
        provider: PROVIDER,
      });
    }
    const branch = typeof opts.branch === 'string' && opts.branch.trim() !== '' ? opts.branch : 'main';
    const budgetPct = typeof opts.budgetPercent === 'number' ? opts.budgetPercent : 50;
    const child = await vms.fork(id, branch, budgetPct);
    const childId = typeof child?.vm_id === 'string' ? child.vm_id : '';
    if (!childId) {
      throw new SandboxBackendError('CHRONOVM_FORK_FAILED', 'ChronoVM fork response did not include vm_id', {
        provider: PROVIDER,
      });
    }
    const childBranch = typeof child.branch === 'string' && child.branch ? child.branch : branch;
    /** @type {SandboxHandle} */
    const handle = {
      id: childId,
      provider: PROVIDER,
      status: typeof child.status === 'string' && child.status ? child.status : 'running',
    };
    if (typeof child.template === 'string' && child.template) handle.template = child.template;
    /** @type {Record<string, unknown>} */
    const metadata = { parentId: id, branch: childBranch };
    if (typeof child.merkle_root === 'string' && child.merkle_root) metadata.merkleRoot = child.merkle_root;
    handle.metadata = metadata;
    return { sandbox: handle, parentId: id, branch: childBranch };
  }

  /**
   * @param {string} sandboxId
   * @returns {Promise<SandboxLifecycleResult>}
   */
  async sleep(sandboxId) {
    const id = requireSandboxId(sandboxId);
    const client = await this._getClient();
    const edge = this._edge(client);
    if (typeof edge.sleep !== 'function') {
      throw new SandboxBackendError('CHRONOVM_CLIENT_INVALID', 'ChronoVM edge.sleep is not available', {
        provider: PROVIDER,
      });
    }
    const result = await edge.sleep(id);
    /** @type {Record<string, unknown>} */
    const metadata = {};
    if (typeof result?.sleepCkptId === 'string' && result.sleepCkptId) metadata.sleepCkptId = result.sleepCkptId;
    if (typeof result?.merkleRoot === 'string' && result.merkleRoot) metadata.merkleRoot = result.merkleRoot;
    if (typeof result?.sleepMs === 'number') metadata.sleepMs = result.sleepMs;
    if (typeof result?.idleComputeCostUsdPerHr === 'number') {
      metadata.idleComputeCostUsdPerHr = result.idleComputeCostUsdPerHr;
    }
    if (typeof result?.derivableWakeUrlTemplate === 'string' && result.derivableWakeUrlTemplate) {
      metadata.derivableWakeUrlTemplate = result.derivableWakeUrlTemplate;
    }
    /** @type {SandboxLifecycleResult} */
    const handle = {
      id: typeof result?.vmId === 'string' && result.vmId ? result.vmId : id,
      provider: PROVIDER,
      status: typeof result?.status === 'string' && result.status ? result.status : 'sleeping',
    };
    if (Object.keys(metadata).length > 0) handle.metadata = metadata;
    return handle;
  }

  /**
   * @param {string} sandboxId
   * @returns {Promise<SandboxLifecycleResult>}
   */
  async wake(sandboxId) {
    const id = requireSandboxId(sandboxId);
    const client = await this._getClient();
    const edge = this._edge(client);
    if (typeof edge.wake !== 'function') {
      throw new SandboxBackendError('CHRONOVM_CLIENT_INVALID', 'ChronoVM edge.wake is not available', {
        provider: PROVIDER,
      });
    }
    const result = await edge.wake(id);
    /** @type {Record<string, unknown>} */
    const metadata = {};
    if (typeof result?.wokenFromCkpt === 'string' && result.wokenFromCkpt) {
      metadata.wokenFromCkpt = result.wokenFromCkpt;
    }
    if (typeof result?.wakeMs === 'number') metadata.wakeMs = result.wakeMs;
    if (typeof result?.wakeFeeUsd === 'number') metadata.wakeFeeUsd = result.wakeFeeUsd;
    /** @type {SandboxLifecycleResult} */
    const handle = {
      id: typeof result?.vmId === 'string' && result.vmId ? result.vmId : id,
      provider: PROVIDER,
      status: typeof result?.status === 'string' && result.status ? result.status : 'running',
    };
    if (Object.keys(metadata).length > 0) handle.metadata = metadata;
    return handle;
  }

  /**
   * @param {string} sandboxId
   * @returns {Promise<SandboxLifecycleResult>}
   */
  async destroy(sandboxId) {
    const id = requireSandboxId(sandboxId);
    const client = await this._getClient();
    const edge = this._edge(client);
    if (typeof edge.deleteSandbox !== 'function') {
      throw new SandboxBackendError(
        'CHRONOVM_CLIENT_INVALID',
        'ChronoVM edge.deleteSandbox is not available',
        { provider: PROVIDER },
      );
    }
    const result = await edge.deleteSandbox(id);
    if (result && result.ok === false) {
      throw new SandboxBackendError('CHRONOVM_DESTROY_FAILED', 'ChronoVM deleteSandbox returned ok=false', {
        provider: PROVIDER,
      });
    }
    return {
      id,
      provider: PROVIDER,
      status: typeof result?.status === 'string' && result.status ? result.status : 'destroyed',
    };
  }
}

/**
 * Convenience factory.
 *
 * @param {ConstructorParameters<typeof ChronoVMSandboxBackend>[0]} [options]
 * @returns {ChronoVMSandboxBackend}
 */
export function createChronoVMSandboxBackend(options) {
  return new ChronoVMSandboxBackend(options);
}
