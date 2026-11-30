/**
 * `ruflo phone` — pair the RuFlo phone app with this computer through ruPro.
 *
 * Ruflo does not pair phones itself. ruPro (cognitum-one/ruflo-ui) owns
 * pairing, and it only adds a device after a person approves it: at the
 * headless phone host's interactive prompt (`rupro-phone-host start`, then
 * `pair <name>`), or in the desktop app's Add device dialog (`ruflo-ui-desktop
 * phone pair` opens it on Windows). This command finds whichever of those is
 * installed and hands the terminal to it.
 *
 * Rules this file keeps:
 * - The child inherits stdin/stdout/stderr. Nothing it prints is captured,
 *   parsed or logged here, so a pairing QR or URL goes to the person's
 *   terminal only.
 * - `pair` and `host start` refuse to run without an interactive terminal,
 *   so an agent's shell or a script cannot start a pairing or a phone server.
 * - There is no MCP tool, flag or environment variable that pairs a device.
 *
 * Launchers are found through RUFLO_PHONE_HOST / RUFLO_DESKTOP (an absolute
 * path to the executable, or to the host's phone-host.mjs), then PATH.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { output } from '../output.js';

export interface PhoneLauncher {
  command: string;
  args: string[];
  /** Where it was found: the environment override, or PATH. */
  source: 'env' | 'path';
  path: string;
}

export interface PhoneDeps {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  isInteractive: () => boolean;
  run: (command: string, args: string[]) => number;
}

/** Overridable by tests; production uses the real process and spawnSync with inherited stdio. */
export const phoneDeps: PhoneDeps = {
  env: process.env,
  platform: process.platform,
  isInteractive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
  run: (command, args) => {
    const result = spawnSync(command, args, { stdio: 'inherit' });
    if (result.error) throw result.error;
    return result.status ?? 1;
  },
};

export const HOST_ENV = 'RUFLO_PHONE_HOST';
export const DESKTOP_ENV = 'RUFLO_DESKTOP';
const HOST_BIN = 'rupro-phone-host';
const DESKTOP_BIN = 'ruflo-ui-desktop';
const HOST_SUBCOMMANDS = ['interfaces', 'start', 'install-qr'] as const;
/** Flags the headless host accepts (scripts/phone-host.mjs in ruflo-ui). */
const HOST_FLAGS = ['bind', 'port', 'profile', 'runtime', 'isolated-home', 'ios-install-url', 'android-install-url', 'save'] as const;

function isExecutable(file: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function launcherFor(file: string, source: PhoneLauncher['source']): PhoneLauncher {
  // A source checkout's launcher is a Node script; run it with this Node.
  return /\.(mjs|cjs|js)$/i.test(file)
    ? { command: process.execPath, args: [file], source, path: file }
    : { command: file, args: [], source, path: file };
}

export function findOnPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext.toLowerCase());
      if (isExecutable(candidate, platform)) return candidate;
    }
  }
  return null;
}

/** Override first (absolute path only, ignored if missing), then PATH. */
export function resolveLauncher(envVar: string, bin: string, deps: PhoneDeps = phoneDeps): PhoneLauncher | null {
  const override = deps.env[envVar]?.trim();
  if (override) {
    if (path.isAbsolute(override) && (isExecutable(override, deps.platform) || /\.(mjs|cjs|js)$/i.test(override) && fs.existsSync(override))) {
      return launcherFor(override, 'env');
    }
    return null;
  }
  const found = findOnPath(bin, deps.env, deps.platform);
  return found ? launcherFor(found, 'path') : null;
}

export interface PhoneStatus {
  headlessHost: { found: boolean; source?: string; path?: string };
  desktop: { found: boolean; source?: string; path?: string; opensPairing: boolean };
  pairing: 'human-approval-only';
}

export function phoneStatus(deps: PhoneDeps = phoneDeps): PhoneStatus {
  const host = resolveLauncher(HOST_ENV, HOST_BIN, deps);
  const desktop = resolveLauncher(DESKTOP_ENV, DESKTOP_BIN, deps);
  return {
    headlessHost: host ? { found: true, source: host.source, path: host.path } : { found: false },
    desktop: desktop
      ? { found: true, source: desktop.source, path: desktop.path, opensPairing: deps.platform === 'win32' }
      : { found: false, opensPairing: false },
    pairing: 'human-approval-only',
  };
}

const NOT_INSTALLED =
  'No ruPro phone pairing found. Install the ruPro desktop app (it pairs from Settings → Phone access), ' +
  `or put ${HOST_BIN} on PATH, or set ${HOST_ENV} to its absolute path.`;

const HOST_STEPS = [
  `  ruflo phone host interfaces              # pick a private address (LAN or Tailscale)`,
  `  ruflo phone host start --bind <address>  # then type: pair <device name>`,
];

function needsTerminal(what: string): CommandResult {
  output.printError(`${what} needs an interactive terminal: a person approves every phone. Run it yourself in a terminal.`);
  return { success: false, exitCode: 1 };
}

async function statusAction(ctx: CommandContext): Promise<CommandResult> {
  const status = phoneStatus();
  if (ctx.flags.json) {
    output.printJson(status);
    return { success: true, data: status };
  }
  output.writeln(`Headless phone host: ${status.headlessHost.found ? `${status.headlessHost.path} (${status.headlessHost.source})` : 'not found'}`);
  output.writeln(`Desktop app:         ${status.desktop.found ? `${status.desktop.path} (${status.desktop.source})` : 'not found'}`);
  output.writeln('');
  if (status.desktop.opensPairing) output.writeln('Pair: ruflo phone pair   (opens Phone access in the desktop app)');
  else if (status.headlessHost.found) output.writeln(['Pair from this terminal:', ...HOST_STEPS].join('\n'));
  else if (status.desktop.found) output.writeln('Pair: open Phone access in the ruPro desktop app (Settings → Phone access) and add a device.');
  else output.writeln(NOT_INSTALLED);
  output.writeln('Pairing always needs a person to approve the phone. Agents cannot pair a device.');
  return { success: true, data: status };
}

async function pairAction(_ctx: CommandContext): Promise<CommandResult> {
  if (!phoneDeps.isInteractive()) return needsTerminal('Phone pairing');
  const desktop = resolveLauncher(DESKTOP_ENV, DESKTOP_BIN);
  if (desktop && phoneDeps.platform === 'win32') {
    const exitCode = phoneDeps.run(desktop.command, [...desktop.args, 'phone', 'pair']);
    return { success: exitCode === 0, exitCode };
  }
  if (resolveLauncher(HOST_ENV, HOST_BIN)) {
    output.writeln(['Start the phone host, then type `pair <device name>` at its prompt:', ...HOST_STEPS].join('\n'));
    return { success: true };
  }
  if (desktop) {
    output.writeln('Open Phone access in the ruPro desktop app (Settings → Phone access) and add a device there.');
    return { success: true };
  }
  output.printError(NOT_INSTALLED);
  return { success: false, exitCode: 1 };
}

/** Rebuilds the host's argv from the flags this command declares; anything else never reaches the child. */
export function hostArgs(sub: string, flags: CommandContext['flags']): string[] {
  const args = [sub];
  for (const name of HOST_FLAGS) {
    const camel = name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    const value = flags[name] ?? flags[camel];
    if (value !== undefined && value !== false && value !== '') args.push(`--${name}`, String(value));
  }
  return args;
}

async function hostAction(ctx: CommandContext): Promise<CommandResult> {
  const sub = ctx.args[0];
  if (!HOST_SUBCOMMANDS.includes(sub as typeof HOST_SUBCOMMANDS[number])) {
    output.printError(`Usage: ruflo phone host <${HOST_SUBCOMMANDS.join('|')}> [options]`);
    return { success: false, exitCode: 1 };
  }
  if (sub === 'start' && !phoneDeps.isInteractive()) return needsTerminal('The phone host');
  const host = resolveLauncher(HOST_ENV, HOST_BIN);
  if (!host) {
    output.printError(`${HOST_BIN} not found. Put it on PATH or set ${HOST_ENV} to its absolute path.`);
    return { success: false, exitCode: 1 };
  }
  const exitCode = phoneDeps.run(host.command, [...host.args, ...hostArgs(sub, ctx.flags)]);
  return { success: exitCode === 0, exitCode };
}

const statusSub: Command = {
  name: 'status',
  description: 'Show which ruPro pairing paths are installed and how to pair',
  options: [{ name: 'json', description: 'Output as JSON', type: 'boolean', default: false }],
  action: statusAction,
};

const pairSub: Command = {
  name: 'pair',
  description: 'Start pairing a phone (interactive terminal only; a person approves the device)',
  action: pairAction,
};

const hostSub: Command = {
  name: 'host',
  description: 'Run the headless ruPro phone host: interfaces | start | install-qr',
  options: [
    { name: 'bind', description: 'Private IPv4 address to listen on (start)', type: 'string' },
    { name: 'port', description: 'Port (start, default 8789)', type: 'string' },
    { name: 'profile', description: 'Runtime profile directory (start)', type: 'string' },
    { name: 'runtime', description: 'ruPro runtime directory (start)', type: 'string' },
    { name: 'isolated-home', description: 'Separate HOME for the runtime (start)', type: 'string' },
    { name: 'ios-install-url', description: 'Public App Store or TestFlight link to show as a QR', type: 'string' },
    { name: 'android-install-url', description: 'Public Android install link to show as a QR', type: 'string' },
    { name: 'save', description: 'Directory to write install QR SVGs to (install-qr)', type: 'string' },
  ],
  action: hostAction,
};

export const phoneCommand: Command = {
  name: 'phone',
  description: 'Pair the RuFlo phone app with this computer through ruPro (a person approves each phone)',
  subcommands: [statusSub, pairSub, hostSub],
  options: [{ name: 'json', description: 'Output as JSON', type: 'boolean', default: false }],
  examples: [
    { command: 'ruflo phone', description: 'What is installed and how to pair' },
    { command: 'ruflo phone pair', description: 'Start pairing from your terminal' },
    { command: 'ruflo phone host interfaces', description: 'List private addresses the headless host can use' },
    { command: 'ruflo phone host start --bind 100.64.0.10', description: 'Run the headless host; type `pair <name>` at its prompt' },
  ],
  action: statusAction,
};

export default phoneCommand;
