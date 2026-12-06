/**
 * Shared access to the opt-in `@claude-flow/phone-host` package.
 *
 * The phone host is NEVER a dependency of @claude-flow/cli, claude-flow or
 * ruflo. `ruflo phone setup` (or the `phone_setup` MCP tool) installs it into a
 * private prefix, `~/.ruflo/phone-host` by default, and everything here finds
 * it there at runtime. Nothing in this file installs anything on its own.
 *
 * Used by `commands/phone.ts` (runs the package's bin with inherited stdio) and
 * `mcp-tools/phone-tools.ts` (imports the package's API in-process).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const PHONE_HOST_PACKAGE = '@claude-flow/phone-host';
export const PHONE_HOST_DEFAULT_RANGE = '^1.0.0';
export const PREFIX_ENV = 'RUFLO_PHONE_HOST_PREFIX';

/** Exact version, optionally with a ^ or ~ range operator: 1.0.0, ^1.2.3, 1.0.0-rc.1. */
const VERSION_RE = /^[\^~]?\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/;
export const DEVICE_ID_RE = /^dev_[A-Za-z0-9_-]{8,64}$/;
/** 1-64 characters, no control characters (the package applies its own rules too). */
const DEVICE_NAME_RE = /^[^\p{Cc}]{1,64}$/u;

export const PHONE_APPS = ['ruflo', 'orca'] as const;
export type PhoneApp = typeof PHONE_APPS[number];

export interface PhoneHostApi {
  daemonStatus(opts?: { stateDir?: string }): Promise<Record<string, unknown>>;
  startDaemon(opts: Record<string, unknown>): Promise<Record<string, unknown>>;
  stopDaemon(opts?: { stateDir?: string }): Promise<Record<string, unknown>>;
  pairDevice(opts: Record<string, unknown>): Promise<Record<string, unknown>>;
  listDevices(opts?: { stateDir?: string }): Promise<Array<Record<string, unknown>>>;
  revokeDevice(deviceId: string, opts?: { stateDir?: string }): Promise<Record<string, unknown>>;
}

export interface PhoneHostLocation {
  prefix: string;
  packageDir: string;
  entry: string;
  bin: string;
}

export interface NpmRunResult {
  exitCode: number;
  stderr?: string;
}

/** Overridable by tests. Production reads the real environment and runs real npm. */
export const phoneHostDeps = {
  env: process.env as NodeJS.ProcessEnv,
  homedir: () => os.homedir(),
  platform: process.platform as NodeJS.Platform,
  /** Import the package entry. Callers check existence first, so a miss is never cached. */
  importEntry: async (entry: string): Promise<PhoneHostApi> =>
    (await import(pathToFileURL(entry).href)) as PhoneHostApi,
  /** Run npm with captured output (MCP: stdout is the protocol channel). */
  runNpmCaptured: (args: string[]): Promise<NpmRunResult> =>
    new Promise((resolve) => {
      const [cmd, argv] = npmInvocation(args, phoneHostDeps.platform);
      execFile(cmd, argv, { timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0;
        resolve({ exitCode: code, stderr: String(stderr ?? '') });
      });
    }),
};

/**
 * On Windows npm is a .cmd shim, which Node refuses to spawn directly
 * (CVE-2024-27980), so it goes through `cmd.exe /d /s /c` with array args.
 * Every argument is validated before it gets here.
 */
export function npmInvocation(args: string[], platform: NodeJS.Platform): [string, string[]] {
  if (platform !== 'win32') return ['npm', args];
  // cmd.exe treats an unquoted ^ as an escape ("@^1.0.0" would arrive as "@1.0.0"), so double it.
  // Node quotes arguments that contain whitespace, and ^ is literal inside quotes: leave those alone.
  const escaped = args.map((a) => (/[\s"]/.test(a) ? a : a.replace(/\^/g, '^^')));
  return ['cmd.exe', ['/d', '/s', '/c', 'npm', ...escaped]];
}

/** The install prefix: RUFLO_PHONE_HOST_PREFIX (absolute only) or ~/.ruflo/phone-host. */
export function resolvePrefix(): { prefix: string } | { error: string } {
  const override = phoneHostDeps.env[PREFIX_ENV]?.trim();
  if (override) {
    if (!path.isAbsolute(override) || override.includes('\0')) {
      return { error: `${PREFIX_ENV} must be an absolute path (got "${override}").` };
    }
    return { prefix: path.normalize(override) };
  }
  return { prefix: path.join(phoneHostDeps.homedir(), '.ruflo', 'phone-host') };
}

export function locate(prefix: string): PhoneHostLocation {
  const packageDir = path.join(prefix, 'node_modules', '@claude-flow', 'phone-host');
  return {
    prefix,
    packageDir,
    entry: path.join(packageDir, 'src', 'index.mjs'),
    bin: path.join(packageDir, 'bin', 'ruflo-phone.mjs'),
  };
}

export interface InstallState {
  installed: boolean;
  version?: string;
  location?: PhoneHostLocation;
  error?: string;
}

/** Installed means the entry and the bin both exist; the version comes from its package.json. */
export function installState(): InstallState {
  const resolved = resolvePrefix();
  if ('error' in resolved) return { installed: false, error: resolved.error };
  const location = locate(resolved.prefix);
  if (!fs.existsSync(location.entry) || !fs.existsSync(location.bin)) return { installed: false, location };
  let version: string | undefined;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(location.packageDir, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string') version = pkg.version;
  } catch {
    // Missing or unreadable package.json: still installed, version unknown.
  }
  return { installed: true, version, location };
}

export function isValidVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION_RE.test(value);
}

/** npm arguments for setup. Throws on an invalid version. */
export function setupArgs(prefix: string, version?: string): string[] {
  if (version !== undefined && !isValidVersion(version)) {
    throw new Error(`Invalid version "${version}": use a semver such as 1.0.0 or ^1.0.0.`);
  }
  return ['install', '--prefix', prefix, '--no-audit', '--no-fund', `${PHONE_HOST_PACKAGE}@${version ?? PHONE_HOST_DEFAULT_RANGE}`];
}

/** How the npm command reads to a person (for display only; never run through a shell). */
export function displayCommand(args: string[]): string {
  return ['npm', ...args].map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' ');
}

export const SETUP_HINT = 'The phone host is not installed. It is opt-in: run `ruflo phone setup` (or the phone_setup MCP tool) first.';

export class PhoneHostNotInstalledError extends Error {
  readonly code = 'not_installed';
  constructor(detail?: string) {
    super(detail ? `${SETUP_HINT} ${detail}` : SETUP_HINT);
    this.name = 'PhoneHostNotInstalledError';
  }
}

/** Import the installed package's API. Checks the file first, so nothing stale is cached. */
export async function loadPhoneHost(): Promise<PhoneHostApi> {
  const state = installState();
  if (state.error) throw new PhoneHostNotInstalledError(state.error);
  if (!state.installed || !state.location) throw new PhoneHostNotInstalledError();
  return phoneHostDeps.importEntry(state.location.entry);
}

// ---- input validation shared by the command and the MCP tools ----

export function validatePort(value: unknown): number | string {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1024 || n > 65535) {
    return 'port must be an integer between 1024 and 65535';
  }
  return n;
}

export function validateDeviceId(value: unknown): string | null {
  return typeof value === 'string' && DEVICE_ID_RE.test(value) ? null : 'deviceId must match ^dev_[A-Za-z0-9_-]{8,64}$';
}

export function validateDeviceName(value: unknown): string | null {
  return typeof value === 'string' && DEVICE_NAME_RE.test(value)
    ? null
    : 'name must be 1-64 characters with no control characters';
}

export function validateAbsolutePath(value: unknown, field: string): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || value.includes('\0')) {
    return `${field} must be a non-empty path`;
  }
  return path.isAbsolute(value) ? null : `${field} must be an absolute path`;
}

/** `ruflo|orca|both` (CLI) to the API's list form. */
export function appsFromFlag(value: string): PhoneApp[] | null {
  if (value === 'both') return ['ruflo', 'orca'];
  return (PHONE_APPS as readonly string[]).includes(value) ? [value as PhoneApp] : null;
}
