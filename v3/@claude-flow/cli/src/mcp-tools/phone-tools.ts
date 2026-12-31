/**
 * phone_* MCP tools: pair the RuFlo or Orca phone app with this computer.
 *
 * Backed by the opt-in package @claude-flow/phone-host, imported lazily from
 * its private prefix (~/.ruflo/phone-host); it is never a dependency of the
 * CLI. Agents may pair phones, including with full access.
 *
 * Rules this file keeps:
 * - Every result is built from an explicit field whitelist, never a spread, so
 *   a pairing code, URL or QR text can never reach the tool output even if the
 *   package returned one.
 * - The MCP server speaks over stdio, so npm output in phone_setup is captured,
 *   never inherited.
 * - Package errors are mapped on `.code`; raw messages are not forwarded.
 */

import { type MCPTool } from './types.js';
import {
  PHONE_APPS,
  PHONE_HOST_PACKAGE,
  PhoneHostNotInstalledError,
  displayCommand,
  installState,
  isValidVersion,
  loadPhoneHost,
  phoneHostDeps,
  resolvePrefix,
  setupArgs,
  validateAbsolutePath,
  validateDeviceId,
  validateDeviceName,
  validatePort,
  type PhoneApp,
} from '../phone/phone-host.js';
import { isIP } from 'node:net';

type Result = { success: boolean } & Record<string, unknown>;

const FULL_ACCESS_WARNING = 'Full access lets a paired phone run any command on this computer as the user.';
const MAX_DIRS = 32;

function invalid(error: string): Result {
  return { success: false, error };
}

const KNOWN_CODES: Record<string, string> = {
  not_installed: 'The phone host is not installed. It is opt-in: call phone_setup first.',
  daemon_not_running: 'The phone daemon is not running. Start it with phone_daemon (action "start").',
  daemon_not_full: 'Full access was requested but the daemon runs without --full. Restart it with phone_daemon start and full: true.',
};

function fromError(e: unknown): Result {
  const code = (e as { code?: unknown })?.code;
  if (e instanceof PhoneHostNotInstalledError) return { success: false, code: 'not_installed', error: e.message };
  if (typeof code === 'string' && KNOWN_CODES[code]) return { success: false, code, error: KNOWN_CODES[code] };
  return { success: false, code: 'phone_host_error', error: 'The phone host reported an error; run `ruflo phone status` or check its log file.' };
}

const pick = (src: Record<string, unknown> | null | undefined, keys: string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (src && src[k] !== undefined) out[k] = src[k];
  return out;
};

const DAEMON_FIELDS = ['running', 'pid', 'endpoint', 'full', 'bundle', 'startedAt', 'logFile'];
const PAIR_FIELDS = ['deviceId', 'access', 'expiresAt', 'shownIn', 'qrFile'];
const DEVICE_FIELDS = ['deviceId', 'name', 'access', 'pending', 'lastSeenAt'];

function validateApps(value: unknown): PhoneApp[] | string {
  if (value === undefined) return [...PHONE_APPS];
  if (!Array.isArray(value) || value.length === 0) return 'apps must be a non-empty array of "ruflo" and/or "orca"';
  for (const a of value) if (!(PHONE_APPS as readonly unknown[]).includes(a)) return 'apps may contain only "ruflo" and "orca"';
  return [...new Set(value as PhoneApp[])];
}

function validateDirs(value: unknown, field: string): string[] | string {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_DIRS) return `${field} must be an array of at most ${MAX_DIRS} absolute paths`;
  for (const p of value) {
    const err = validateAbsolutePath(p, field);
    if (err) return err;
  }
  return value as string[];
}

/** Validated startDaemon options, or an error string. */
export function daemonStartOptions(input: Record<string, unknown>): Record<string, unknown> | string {
  if (input.full !== undefined && typeof input.full !== 'boolean') return 'full must be a boolean';
  const projects = validateDirs(input.projects, 'projects');
  if (typeof projects === 'string') return projects;
  const workspaces = validateDirs(input.workspaces, 'workspaces');
  if (typeof workspaces === 'string') return workspaces;
  const apps = validateApps(input.apps);
  if (typeof apps === 'string') return apps;
  const opts: Record<string, unknown> = { full: input.full === true, projects, workspaces, apps, bundle: null };
  if (input.bundle !== undefined) {
    const err = validateAbsolutePath(input.bundle, 'bundle');
    if (err) return err;
    opts.bundle = input.bundle;
  }
  if (input.port !== undefined) {
    const port = validatePort(input.port);
    if (typeof port === 'string') return port;
    opts.port = port;
  }
  if (input.bind !== undefined) {
    if (typeof input.bind !== 'string' || isIP(input.bind) === 0) return 'bind must be an IPv4 or IPv6 address';
    opts.bind = input.bind;
  }
  return opts;
}

/** Validated pairDevice options, or an error string. */
export function pairOptions(input: Record<string, unknown>): Record<string, unknown> | string {
  const name = input.name === undefined ? 'Phone' : input.name;
  const nameErr = validateDeviceName(name);
  if (nameErr) return nameErr;
  const access = input.access ?? 'read';
  if (access !== 'read' && access !== 'full') return 'access must be "read" or "full"';
  const show = input.show ?? 'window';
  if (show !== 'window' && show !== 'file') return 'show must be "window" or "file" (a QR is never returned in tool output)';
  const apps = validateApps(input.apps);
  if (typeof apps === 'string') return apps;
  return { name, access, apps, show };
}

const dirsProp = (what: string) => ({ type: 'array', items: { type: 'string' }, description: `${what} (absolute paths, at most ${MAX_DIRS})` });
const appsProp = { type: 'array', items: { type: 'string', enum: [...PHONE_APPS] }, description: 'Phone apps allowed to pair: "ruflo" (RuFlo app) and/or "orca" (Orca app). Default both.' };

export const phoneTools: MCPTool[] = [
  {
    name: 'phone_status',
    description: `Show whether the opt-in phone host (${PHONE_HOST_PACKAGE}) is installed, its version, and whether its daemon runs (endpoint, full access). Read-only. ${FULL_ACCESS_WARNING}`,
    category: 'phone',
    inputSchema: { type: 'object', properties: {} },
    handler: async (): Promise<Result> => {
      const state = installState();
      if (state.error) return { success: false, installed: false, error: state.error };
      const base = { success: true, installed: state.installed, version: state.version ?? null, prefix: state.location?.prefix ?? null };
      if (!state.installed) return { ...base, daemon: null, hint: KNOWN_CODES.not_installed };
      try {
        const api = await loadPhoneHost();
        return { ...base, daemon: pick(await api.daemonStatus(), DAEMON_FIELDS) };
      } catch (e) {
        return { ...base, daemon: null, daemonError: fromError(e).error };
      }
    },
  },
  {
    name: 'phone_setup',
    description: `Install the opt-in phone host package ${PHONE_HOST_PACKAGE} with npm into ~/.ruflo/phone-host (or RUFLO_PHONE_HOST_PREFIX). Downloads from the npm registry. Returns the npm command it ran and the result. Once installed, phones can be paired; ${FULL_ACCESS_WARNING}`,
    category: 'phone',
    inputSchema: {
      type: 'object',
      properties: { version: { type: 'string', description: 'Version to install, e.g. 1.0.0 or ^1.0.0 (default ^1.0.0)' } },
    },
    handler: async (input): Promise<Result> => {
      if (input.version !== undefined && !isValidVersion(input.version)) return invalid('version must be a semver such as 1.0.0 or ^1.0.0');
      const resolved = resolvePrefix();
      if ('error' in resolved) return invalid(resolved.error);
      const args = setupArgs(resolved.prefix, input.version as string | undefined);
      const command = displayCommand(args);
      const { exitCode, stderr } = await phoneHostDeps.runNpmCaptured(args);
      const state = installState();
      if (exitCode !== 0 || !state.installed) {
        return { success: false, command, exitCode, installed: state.installed, error: 'npm install failed', stderrTail: (stderr ?? '').slice(-2000) };
      }
      return { success: true, command, exitCode, installed: true, version: state.version ?? null, prefix: resolved.prefix };
    },
  },
  {
    name: 'phone_daemon',
    description: `Start, stop or inspect the background phone host. start takes full (boolean), projects, workspaces, bundle, apps, port (1024-65535) and bind (IP). With full: true, ${FULL_ACCESS_WARNING.charAt(0).toLowerCase()}${FULL_ACCESS_WARNING.slice(1)}`,
    category: 'phone',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'status'], description: 'What to do' },
        full: { type: 'boolean', description: `Allow full-access pairing. ${FULL_ACCESS_WARNING}` },
        projects: dirsProp('Project directories phones may open'),
        workspaces: dirsProp('Workspace directories'),
        bundle: { type: 'string', description: 'Absolute path of a phone web bundle to serve' },
        apps: appsProp,
        port: { type: 'number', description: 'Port to listen on (1024-65535)' },
        bind: { type: 'string', description: 'IP address to listen on (LAN or Tailscale)' },
      },
      required: ['action'],
    },
    handler: async (input): Promise<Result> => {
      const action = input.action;
      if (action !== 'start' && action !== 'stop' && action !== 'status') return invalid('action must be start, stop or status');
      let opts: Record<string, unknown> | undefined;
      if (action === 'start') {
        const built = daemonStartOptions(input);
        if (typeof built === 'string') return invalid(built);
        opts = built;
      }
      try {
        const api = await loadPhoneHost();
        if (action === 'stop') return { success: true, stopped: (await api.stopDaemon()).stopped === true };
        const status = action === 'start' ? await api.startDaemon(opts!) : await api.daemonStatus();
        return { success: true, daemon: pick(status, DAEMON_FIELDS) };
      } catch (e) {
        return fromError(e);
      }
    },
  },
  {
    name: 'phone_pair',
    description: `Pair a phone (RuFlo or Orca app) with the running daemon. The pairing QR is shown in a window on this computer (show: "window", default) or written to a file (show: "file"); the code, link and QR are never returned. access "full" needs a daemon started with full: true; ${FULL_ACCESS_WARNING}`,
    category: 'phone',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name for the phone (1-64 characters, default "Phone")' },
        access: { type: 'string', enum: ['read', 'full'], description: `read (default) or full. ${FULL_ACCESS_WARNING}` },
        apps: appsProp,
        show: { type: 'string', enum: ['window', 'file'], description: 'Where the QR appears (default window)' },
      },
    },
    handler: async (input): Promise<Result> => {
      const opts = pairOptions(input);
      if (typeof opts === 'string') return invalid(opts);
      try {
        const api = await loadPhoneHost();
        const paired = pick(await api.pairDevice(opts), PAIR_FIELDS);
        return { success: true, ...paired, ...(opts.access === 'full' ? { warning: FULL_ACCESS_WARNING } : {}) };
      } catch (e) {
        return fromError(e);
      }
    },
  },
  {
    name: 'phone_devices',
    description: `List paired phones (deviceId, name, access, pending, lastSeenAt). Revoke unused phones with phone_revoke. ${FULL_ACCESS_WARNING}`,
    category: 'phone',
    inputSchema: { type: 'object', properties: {} },
    handler: async (): Promise<Result> => {
      try {
        const api = await loadPhoneHost();
        const devices = await api.listDevices();
        return { success: true, devices: (Array.isArray(devices) ? devices : []).map((d) => pick(d, DEVICE_FIELDS)) };
      } catch (e) {
        return fromError(e);
      }
    },
  },
  {
    name: 'phone_revoke',
    description: `Revoke a paired phone by deviceId (from phone_devices); it can no longer connect. ${FULL_ACCESS_WARNING}`,
    category: 'phone',
    inputSchema: {
      type: 'object',
      properties: { deviceId: { type: 'string', description: 'Device id, e.g. dev_abc12345' } },
      required: ['deviceId'],
    },
    handler: async (input): Promise<Result> => {
      const err = validateDeviceId(input.deviceId);
      if (err) return invalid(err);
      try {
        const api = await loadPhoneHost();
        return { success: true, revoked: (await api.revokeDevice(input.deviceId as string)).revoked === true };
      } catch (e) {
        return fromError(e);
      }
    },
  },
];
