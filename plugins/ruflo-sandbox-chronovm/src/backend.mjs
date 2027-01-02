// @ts-check
/**
 * Vendor-neutral sandbox execution backend contract (ADR-492).
 *
 * The interface is structural: any object with a non-empty `provider` string
 * and the seven async methods below satisfies it. `assertSandboxBackend`
 * validates that shape at a composition boundary without binding to a
 * provider SDK.
 *
 * @typedef {Object} SandboxCreateOptions
 * @property {string} [template]
 * @property {string} [name]
 * @property {number} [vcpus]
 * @property {number} [memoryMiB]
 *
 * @typedef {Object} SandboxHandle
 * @property {string} id
 * @property {string} provider
 * @property {string} [template]
 * @property {string} [status]
 * @property {Record<string, unknown>} [metadata]
 *
 * @typedef {Object} SandboxExecRequest
 * @property {string} command
 * @property {number} [timeoutSeconds]
 * @property {string} [idempotencyKey]
 *
 * @typedef {Object} SandboxExecResult
 * @property {boolean} ok
 * @property {string} stdout
 * @property {string} [stderr]
 * @property {number} [exitCode]
 * @property {Record<string, unknown>} [metadata]
 *
 * @typedef {Object} SandboxCheckpointOptions
 * @property {string} [label]
 *
 * @typedef {Object} SandboxCheckpoint
 * @property {string} id
 * @property {string} sandboxId
 * @property {string} [merkleRoot]
 * @property {number} [turn]
 * @property {Record<string, unknown>} [metadata]
 *
 * @typedef {Object} SandboxForkOptions
 * @property {string} [branch]
 * @property {string} [checkpointId]
 * @property {number} [budgetPercent]
 *
 * @typedef {Object} SandboxForkResult
 * @property {SandboxHandle} sandbox
 * @property {string} parentId
 * @property {string} [branch]
 *
 * @typedef {Object} SandboxLifecycleResult
 * @property {string} id
 * @property {string} provider
 * @property {string} status
 * @property {Record<string, unknown>} [metadata]
 *
 * @typedef {Object} SandboxExecutionBackend
 * @property {string} provider
 * @property {(options?: SandboxCreateOptions) => Promise<SandboxHandle>} create
 * @property {(sandboxId: string, request: SandboxExecRequest) => Promise<SandboxExecResult>} exec
 * @property {(sandboxId: string, options?: SandboxCheckpointOptions) => Promise<SandboxCheckpoint>} checkpoint
 * @property {(sandboxId: string, options?: SandboxForkOptions) => Promise<SandboxForkResult>} fork
 * @property {(sandboxId: string) => Promise<SandboxLifecycleResult>} sleep
 * @property {(sandboxId: string) => Promise<SandboxLifecycleResult>} wake
 * @property {(sandboxId: string) => Promise<SandboxLifecycleResult>} destroy
 */

/** Required methods of a `SandboxExecutionBackend`, in contract order. */
export const SANDBOX_BACKEND_METHODS = Object.freeze([
  'create',
  'exec',
  'checkpoint',
  'fork',
  'sleep',
  'wake',
  'destroy',
]);

/**
 * Error raised by backend validators and adapters. `code` is a stable
 * machine-readable tag (`INVALID_BACKEND`, `INVALID_ARGUMENT`, `UNSUPPORTED`,
 * `CHRONOVM_SDK_MISSING`, provider failures, ...).
 */
export class SandboxBackendError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ cause?: unknown, provider?: string }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SandboxBackendError';
    this.code = code;
    if (options.provider !== undefined) this.provider = options.provider;
  }
}

/**
 * Inspect a value without throwing.
 *
 * @param {unknown} value
 * @returns {{ valid: boolean, missing: string[], issues: string[] }}
 */
export function inspectSandboxBackend(value) {
  if (value === null || typeof value !== 'object') {
    return {
      valid: false,
      missing: [...SANDBOX_BACKEND_METHODS],
      issues: ['provider'],
    };
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  const missing = SANDBOX_BACKEND_METHODS.filter((name) => typeof record[name] !== 'function');
  const issues = [];
  if (typeof record.provider !== 'string' || record.provider.trim() === '') {
    issues.push('provider');
  }
  return {
    valid: issues.length === 0 && missing.length === 0,
    missing,
    issues,
  };
}

/**
 * Return true when `value` structurally implements the contract.
 *
 * @param {unknown} value
 * @returns {value is SandboxExecutionBackend}
 */
export function isSandboxExecutionBackend(value) {
  return inspectSandboxBackend(value).valid;
}

/**
 * Validate a backend and return it typed, or throw `INVALID_BACKEND`.
 *
 * @template {unknown} T
 * @param {T} value
 * @returns {T & SandboxExecutionBackend}
 */
export function assertSandboxBackend(value) {
  const report = inspectSandboxBackend(value);
  if (!report.valid) {
    const parts = [];
    if (report.issues.includes('provider')) parts.push('provider (non-empty string)');
    if (report.missing.length > 0) parts.push(`methods: ${report.missing.join(', ')}`);
    throw new SandboxBackendError(
      'INVALID_BACKEND',
      `Not a SandboxExecutionBackend: missing ${parts.join('; ')}`,
    );
  }
  return /** @type {T & SandboxExecutionBackend} */ (value);
}
