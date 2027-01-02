// The methods a paired phone may call. Read-only by design: no terminals, no file writes, no agent
// launches, no git writes (projects.mjs only reads `git worktree list`). Anything not listed here answers `method_not_found`.
import { hostname } from 'node:os';
import { BUNDLE_CAPABILITY, BundleError } from './bundle.mjs';
import { createTeamSnapshotRead } from './team-snapshot.mjs';
import { createWorkspaceReads } from './workspace-reads.mjs';

/** Orca runtime protocol this host speaks (src/shared/protocol-version.ts). */
export const RUNTIME_PROTOCOL_VERSION = 3;
export const MIN_COMPATIBLE_MOBILE_VERSION = 2;
const MAX_REQUEST_CHARS = 64 * 1024;
/**
 * Capabilities a full-access phone is told about. The Orca app hides a feature unless its host lists
 * it: `terminal.quick-commands.v1` gates the quick-commands sheet (Orca src/shared/runtime-capability-constants.ts).
 */
export const FULL_ACCESS_CAPABILITIES = Object.freeze(['terminal.quick-commands.v1']);

/**
 * @param {{ runtimeId: string, bundle: null | { manifestReply: Function, chunk: Function, range: Function }, projects?: null | { repoList: Function, worktreePs: Function }, machineName?: string }} ctx
 */
export class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Returned by a streaming handler that has already sent its frames itself through `conn.push`. */
export const STREAMING = Symbol('streaming');

/**
 * @param {{ runtimeId: string, bundle: any, projects?: any, machineName?: string,
 *   fullMethods?: null | Record<string, (params: any, conn: object) => unknown> }} ctx
 *   fullMethods: terminal and agent methods, present only on a host started with --full, and
 *   answered only for a device paired with full access. Anyone else gets method_not_found.
 */
export function createDispatcher({ runtimeId, bundle, projects = null, machineName = hostname(), fullMethods = null }) {
  const meta = { runtimeId };
  /** @type {Record<string, (params: any) => unknown>} */
  const methods = {
    'status.get': (_p, conn) => ({
      runtimeId,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      minCompatibleMobileVersion: MIN_COMPATIBLE_MOBILE_VERSION,
      capabilities: [
        ...(bundle ? [BUNDLE_CAPABILITY] : []),
        ...(fullMethods && conn?.access?.() === 'full' ? FULL_ACCESS_CAPABILITIES : []),
      ],
      hostPlatform: process.platform,
      machineName,
      floatingWorkspaceEnabled: false,
    }),
    'worktree.ps': (p) => (projects ? projects.worktreePs(p) : { worktrees: [], totalCount: 0, truncated: false }),
    'repo.list': () => (projects ? projects.repoList() : { repos: [] }),
    ...(projects ? createWorkspaceReads({ projects }) : {}),
    // Teams & swarm: read-only, so a monitor phone gets it too, as on the RuPro desktop.
    ...(projects ? createTeamSnapshotRead({ projects }) : {}),
  };
  if (bundle) {
    methods['mobileWeb.bundle.manifest'] = () => bundle.manifestReply();
    methods['mobileWeb.bundle.chunk'] = (p) => bundle.chunk(p);
    methods['mobileWeb.bundle.range'] = (p) => bundle.range(p);
  }

  const fail = (id, code, message) => ({ id, ok: false, error: { code, message }, _meta: meta });
  // Names (never params) of methods a phone asked for and was refused, to find what the app needs.
  /** @type {Map<string, number>} */
  const refused = new Map();
  const noteRefused = (name) => {
    const key = name.replace(/[^A-Za-z0-9._-]/g, '?').slice(0, 80);
    if (refused.has(key) || refused.size < 64) refused.set(key, (refused.get(key) ?? 0) + 1);
  };

  /**
   * Handles one decrypted request and returns the reply object, null for input with no id to
   * answer (which the caller counts as a protocol error), or undefined when a streaming handler
   * already answered through conn.push.
   * @param {string} text
   */
  async function handle(text, conn = null) {
    if (text.length > MAX_REQUEST_CHARS) return null;
    let req;
    try { req = JSON.parse(text); } catch { return null; }
    if (!req || typeof req !== 'object' || typeof req.id !== 'string' || req.id.length === 0 || req.id.length > 128) return null;
    if (typeof req.method !== 'string') return fail(req.id, 'invalid_argument', 'Missing method');
    const full = fullMethods && conn?.access?.() === 'full' && Object.hasOwn(fullMethods, req.method) ? fullMethods[req.method] : null;
    const fn = full ?? (Object.hasOwn(methods, req.method) ? methods[req.method] : null);
    if (!fn) noteRefused(req.method);
    if (!fn) return fail(req.id, 'method_not_found', `${req.method.slice(0, 80)} is not available on a ruflo phone host`);
    try {
      const push = (result, streaming = true) => conn?.push({ id: req.id, ok: true, result, ...(streaming ? { streaming: true } : {}), _meta: meta });
      const result = await fn(req.params ?? null, conn ? { ...conn, push, requestId: req.id } : null);
      if (result === STREAMING) return undefined;
      return { id: req.id, ok: true, result, _meta: meta };
    } catch (e) {
      if (e instanceof BundleError) return fail(req.id, 'invalid_argument', e.code);
      if (e instanceof RpcError) return fail(req.id, e.code, e.message);
      return fail(req.id, 'internal_error', 'Request failed');
    }
  }

  return { handle, methodNames: () => Object.keys(methods), refusedMethods: () => [...refused].sort((a, b) => b[1] - a[1]) };
}
