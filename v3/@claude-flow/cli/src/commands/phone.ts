/**
 * `ruflo phone` — pair the RuFlo phone app (or the stock Orca phone app) with
 * this computer over LAN or Tailscale, end-to-end encrypted.
 *
 * The phone host lives in the opt-in package `@claude-flow/phone-host`, which
 * is never a dependency of ruflo. `ruflo phone setup` installs it into a private
 * prefix (~/.ruflo/phone-host, or RUFLO_PHONE_HOST_PREFIX); every other
 * subcommand runs that package's bin. Nothing installs silently.
 *
 * Rules this file keeps:
 * - The child inherits stdin/stdout/stderr. Its output (which carries pairing
 *   codes and QR codes) is never captured, parsed or logged here.
 * - The child's argv is rebuilt from the options each subcommand declares, and
 *   any other flag is refused, so nothing typed is silently dropped or changed.
 */

import { spawnSync } from 'node:child_process';
import type { Command, CommandContext, CommandOption, CommandResult } from '../types.js';
import { output } from '../output.js';
import {
  PHONE_HOST_PACKAGE,
  SETUP_HINT,
  appsFromFlag,
  displayCommand,
  installState,
  isValidVersion,
  loadPhoneHost,
  npmInvocation,
  resolvePrefix,
  setupArgs,
  validateDeviceId,
  validateDeviceName,
  validatePort,
} from '../phone/phone-host.js';

export const phoneCommandDeps = {
  /** Runs a child with inherited stdio and returns its exit code. */
  run: (command: string, args: string[]): number => {
    const result = spawnSync(command, args, { stdio: 'inherit', env: { ...process.env, RUFLO_PHONE_CMD: 'ruflo phone' } });
    if (result.error) throw result.error;
    return result.status ?? 1;
  },
  platform: process.platform as NodeJS.Platform,
};

/** Global CLI flags the parser always fills in; they are never forwarded. */
const GLOBAL_KEYS = new Set(['_', 'help', 'h', 'version', 'V', 'verbose', 'v', 'quiet', 'Q', 'config', 'c', 'format', 'noColor', 'color', 'interactive', 'i']);

const camel = (name: string) => name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

const opt = {
  project: { name: 'project', description: 'Project directory the phone may open (repeatable)', type: 'array' },
  workspace: { name: 'workspace', description: 'Workspace directory (repeatable)', type: 'array' },
  bind: { name: 'bind', description: 'Address to listen on (LAN or Tailscale IP)', type: 'string' },
  port: { name: 'port', description: 'Port to listen on (1024-65535)', type: 'string' },
  bundle: { name: 'bundle', description: 'Directory of the phone web bundle to serve', type: 'string' },
  name: { name: 'name', description: 'Name for the phone being paired', type: 'string' },
  app: { name: 'app', description: 'Which phone app may pair', type: 'string', choices: ['ruflo', 'orca', 'both'] },
  full: { name: 'full', description: 'Full access: the phone can run any command on this computer as you', type: 'boolean' },
  show: { name: 'show', description: 'Where the pairing QR appears', type: 'string', choices: ['terminal', 'window', 'file'] },
  json: { name: 'json', description: 'Output as JSON', type: 'boolean' },
} satisfies Record<string, CommandOption>;

type OptName = keyof typeof opt;

/** Rebuild the bin's argv from declared options; refuse anything undeclared or invalid. */
export function forwardArgs(sub: string[], allowed: OptName[], ctx: CommandContext): { args: string[] } | { error: string } {
  const allowedKeys = new Set(allowed.map((n) => camel(opt[n].name)));
  for (const key of Object.keys(ctx.flags)) {
    if (!GLOBAL_KEYS.has(key) && !allowedKeys.has(key)) return { error: `Unknown option for ruflo phone ${sub.join(' ')}: --${key}` };
  }
  const args = [...sub];
  for (const n of allowed) {
    const o = opt[n];
    const value = ctx.flags[camel(o.name)];
    if (value === undefined || value === false || value === '') continue;
    if (o.type === 'boolean') {
      if (value === true) args.push(`--${o.name}`);
      continue;
    }
    for (const v of Array.isArray(value) ? value : [value]) {
      const s = String(v);
      if (n === 'port' && typeof validatePort(s) === 'string') return { error: `--port: ${validatePort(s)}` };
      if (n === 'name' && validateDeviceName(s)) return { error: `--name: ${validateDeviceName(s)}` };
      if (n === 'app' && !appsFromFlag(s)) return { error: '--app must be ruflo, orca or both' };
      args.push(`--${o.name}`, s);
    }
  }
  return { args };
}

function runBin(args: string[]): CommandResult {
  const state = installState();
  if (state.error) {
    output.printError(state.error);
    return { success: false, exitCode: 1 };
  }
  if (!state.installed || !state.location) {
    output.printError('The phone host is not installed. It is opt-in; install it with:');
    output.writeln('  ruflo phone setup');
    return { success: false, exitCode: 1 };
  }
  const exitCode = phoneCommandDeps.run(process.execPath, [state.location.bin, ...args]);
  return { success: exitCode === 0, exitCode };
}

function fail(message: string): CommandResult {
  output.printError(message);
  return { success: false, exitCode: 1 };
}

/** Subcommand whose child argv is `sub` plus the declared, validated options. */
function passthrough(name: string, sub: string[], allowed: OptName[], description: string, positional?: (ctx: CommandContext) => string | null): Command {
  return {
    name,
    description,
    options: allowed.map((n) => opt[n]),
    action: async (ctx) => {
      const built = forwardArgs(sub, allowed, ctx);
      if ('error' in built) return fail(built.error);
      if (positional) {
        const error = positional(ctx);
        if (error) return fail(error);
        built.args.push(...ctx.args);
      } else if (ctx.args.length > 0) {
        return fail(`Unexpected argument for ruflo phone ${sub.join(' ')}: ${ctx.args[0]}`);
      }
      return runBin(built.args);
    },
  };
}

async function setupAction(ctx: CommandContext): Promise<CommandResult> {
  const fromFlag = typeof ctx.flags.version === 'string' ? ctx.flags.version : undefined;
  if (ctx.args.length > 1 || (ctx.args.length === 1 && fromFlag)) return fail('Usage: ruflo phone setup [--version <semver>]');
  const version = fromFlag ?? ctx.args[0];
  if (version !== undefined && !isValidVersion(version)) return fail(`Invalid version "${version}": use a semver such as 1.0.0 or ^1.0.0.`);
  const resolved = resolvePrefix();
  if ('error' in resolved) return fail(resolved.error);
  const args = setupArgs(resolved.prefix, version);
  output.writeln(`Installing ${PHONE_HOST_PACKAGE} (opt-in) into ${resolved.prefix}:`);
  output.writeln(`  ${displayCommand(args)}`);
  const [cmd, argv] = npmInvocation(args, phoneCommandDeps.platform);
  const exitCode = phoneCommandDeps.run(cmd, argv);
  if (exitCode !== 0) return fail(`npm exited with code ${exitCode}`);
  const state = installState();
  if (!state.installed) return fail(`npm finished but ${PHONE_HOST_PACKAGE} was not found in ${resolved.prefix}.`);
  output.writeln(`Installed ${PHONE_HOST_PACKAGE}${state.version ? `@${state.version}` : ''}. Next: ruflo phone daemon start, then ruflo phone pair.`);
  return { success: true, data: { prefix: resolved.prefix, version: state.version } };
}

async function statusAction(ctx: CommandContext): Promise<CommandResult> {
  const state = installState();
  let daemon: Record<string, unknown> | null = null;
  let daemonError: string | undefined;
  if (state.installed) {
    try {
      const api = await loadPhoneHost();
      const s = await api.daemonStatus();
      daemon = { running: s.running === true, pid: s.pid, endpoint: s.endpoint, full: s.full, startedAt: s.startedAt, logFile: s.logFile };
    } catch (e) {
      daemonError = (e as Error).message;
    }
  }
  const data = {
    installed: state.installed,
    version: state.version ?? null,
    prefix: state.location?.prefix ?? null,
    daemon,
    ...(state.error || daemonError ? { error: state.error ?? daemonError } : {}),
  };
  if (ctx.flags.json) {
    output.printJson(data);
    return { success: true, data };
  }
  if (state.error) output.printError(state.error);
  output.writeln(`Phone host: ${state.installed ? `installed${state.version ? ` (${state.version})` : ''} in ${data.prefix}` : 'not installed'}`);
  if (!state.installed) {
    output.writeln(SETUP_HINT.replace('`ruflo phone setup` (or the phone_setup MCP tool)', '`ruflo phone setup`'));
  } else if (daemon) {
    output.writeln(`Daemon:     ${daemon.running ? `running${daemon.endpoint ? ` at ${String(daemon.endpoint)}` : ''}${daemon.full ? ' (full access)' : ' (read-only)'}` : 'stopped'}`);
  } else if (daemonError) {
    output.writeln(`Daemon:     unknown (${daemonError})`);
  }
  return { success: true, data };
}

const setupSub: Command = {
  name: 'setup',
  description: `Install ${PHONE_HOST_PACKAGE} (opt-in) into ~/.ruflo/phone-host`,
  options: [{ name: 'version', description: 'Version to install (default ^1.0.0)', type: 'string' }],
  action: setupAction,
};

const statusSub: Command = {
  name: 'status',
  description: 'Show whether the phone host is installed and whether its daemon runs',
  options: [opt.json],
  action: statusAction,
};

const daemonOpts: OptName[] = ['project', 'workspace', 'bind', 'port', 'bundle', 'app', 'full'];

const daemonSub: Command = {
  name: 'daemon',
  description: 'Run the phone host in the background: start | stop | status',
  subcommands: [
    passthrough('start', ['daemon', 'start'], daemonOpts, 'Start the background phone host (--full lets phones run commands as you)'),
    passthrough('stop', ['daemon', 'stop'], [], 'Stop the background phone host'),
    passthrough('status', ['daemon', 'status'], ['json'], 'Show the background phone host status'),
  ],
  action: async (ctx) => {
    const built = forwardArgs(['daemon', 'status'], [], ctx);
    if ('error' in built) return fail(built.error);
    if (ctx.args.length > 0) return fail('Usage: ruflo phone daemon <start|stop|status> [options]');
    return runBin(built.args);
  },
};

const revokePositional = (ctx: CommandContext): string | null =>
  ctx.args.length !== 1 ? 'Usage: ruflo phone revoke <deviceId>' : validateDeviceId(ctx.args[0]);

export const phoneCommand: Command = {
  name: 'phone',
  description: 'Pair the RuFlo or Orca phone app with this computer (opt-in: run `ruflo phone setup` first)',
  subcommands: [
    setupSub,
    statusSub,
    passthrough('start', ['start'], [...daemonOpts, 'name'], 'Run the phone host in the foreground with an interactive prompt'),
    daemonSub,
    passthrough('pair', ['pair'], ['full', 'app', 'name', 'show'], 'Pair a phone with the running daemon (--full: the phone can run commands as you)'),
    passthrough('devices', ['devices'], ['json'], 'List paired phones'),
    passthrough('revoke', ['revoke'], [], 'Revoke a paired phone: ruflo phone revoke <deviceId>', revokePositional),
    passthrough('interfaces', ['interfaces'], [], 'List addresses the host can listen on (LAN, Tailscale)'),
  ],
  options: [opt.json],
  examples: [
    { command: 'ruflo phone setup', description: `Install ${PHONE_HOST_PACKAGE} (opt-in)` },
    { command: 'ruflo phone daemon start --full', description: 'Run the host in the background with full access' },
    { command: 'ruflo phone pair --full --name "My iPhone"', description: 'Pair a phone; the QR shows in this terminal' },
    { command: 'ruflo phone devices', description: 'List paired phones' },
  ],
  action: statusAction,
};

export default phoneCommand;
