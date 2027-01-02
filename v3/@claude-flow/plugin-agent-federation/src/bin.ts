#!/usr/bin/env node
/**
 * Standalone CLI shim for @claude-flow/plugin-agent-federation.
 * Maps `ruflo-federation <subcommand> [args]` -> CLICommandDefinition handlers.
 *
 * Auth/config via .env (loaded from CWD or any parent):
 *   FEDERATION_NODE_ID        - persistent node identity (fallback: FEDERATION_NODE_NAME)
 *   FEDERATION_NODE_NAME      - legacy node name env var
 *   FEDERATION_BIND_HOST      - bind address (default: 127.0.0.1, ADR-166 Phase 3d)
 *   FEDERATION_BIND_PORT      - bind port (default: 8443)
 *   FEDERATION_TRUST_LEVEL    - default trust tier (default: untrusted)
 */

import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { AgentFederationPlugin } from './plugin.js';
import type { CLICommandDefinition, PluginContext } from '@claude-flow/shared/src/plugin-interface.js';

export interface ParsedArgs {
  _: string[];
  [k: string]: unknown;
}

export interface MakeContextOptions {
  nodeId?: string;
  endpoint?: string;
  host?: string;
  port?: number;
  complianceMode?: string;
  listen?: boolean;
}

function loadDotenv(): { loaded: string | null; count: number } {
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const candidate = resolve(dir, '.env');
    if (existsSync(candidate)) {
      const text = readFileSync(candidate, 'utf8');
      let count = 0;
      for (const rawLine of text.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq < 1) continue;
        const key = line.slice(0, eq).trim();
        let val = line.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (process.env[key] === undefined) {
          process.env[key] = val;
          count++;
        }
      }
      return { loaded: candidate, count };
    }
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  return { loaded: null, count: 0 };
}

export function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > -1) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          out[key] = true;
        } else {
          out[key] = next;
          i++;
        }
      }
    } else if (a.startsWith('-') && a.length > 1) {
      const key = a.slice(1);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

export function applyCommandMetadata(
  rawArgs: ParsedArgs,
  cmd: CLICommandDefinition,
): { args: ParsedArgs; error?: string } {
  const args: ParsedArgs = { ...rawArgs, _: [...rawArgs._] };
  const optionAliases: Record<string, string> = {};
  for (const opt of cmd.options ?? []) {
    if (opt.short) {
      optionAliases[opt.short] = opt.name;
    }
  }
  const fallbackAliases: Record<string, string> = {
    n: optionAliases['n'] ?? 'name',
    h: optionAliases['h'] ?? 'host',
    p: optionAliases['p'] ?? 'port',
    t: optionAliases['t'] ?? 'token',
    u: optionAliases['u'] ?? 'url',
    f: optionAliases['f'] ?? 'format',
  };
  const aliases = { ...fallbackAliases, ...optionAliases };
  for (const [s, l] of Object.entries(aliases)) {
    if (s in args && !(l in args)) {
      args[l] = args[s];
    }
  }

  for (const opt of cmd.options ?? []) {
    if (args[opt.name] === undefined && opt.default !== undefined) {
      args[opt.name] = opt.default;
    }
    const val = args[opt.name];
    if (val !== undefined && opt.type === 'number') {
      if (typeof val === 'boolean' || (typeof val === 'string' && val.trim() === '')) {
        return { args, error: `Invalid number for --${opt.name}` };
      }
      const n = Number(val);
      if (!Number.isFinite(n)) {
        return { args, error: `Invalid number for --${opt.name}: ${String(val)}` };
      }
      args[opt.name] = n;
    } else if (val !== undefined && opt.type === 'boolean' && typeof val === 'string') {
      if (val === 'true') args[opt.name] = true;
      else if (val === 'false') args[opt.name] = false;
    }
  }
  return { args };
}

export function validateCommandArgs(args: ParsedArgs, cmd: CLICommandDefinition): string | null {
  for (let i = 0; i < (cmd.arguments?.length ?? 0); i++) {
    const argDef = cmd.arguments![i]!;
    if (argDef.required) {
      const value = args._[i];
      if (typeof value !== 'string' || value.trim().length === 0) {
        return `Missing required argument: <${argDef.name}>`;
      }
    }
  }
  for (const opt of cmd.options ?? []) {
    if (opt.required) {
      const value = args[opt.name];
      if (
        value === undefined ||
        value === null ||
        value === true ||
        (typeof value === 'string' && value.trim().length === 0)
      ) {
        return `Missing required option: --${opt.name}`;
      }
    }
  }
  return null;
}

/**
 * Resolve federation subcommand. Supports multi-word like
 * `federation peers add`, `federation peers remove`.
 */
export function resolveCommand(
  argv: string[],
  commandNames: string[],
): { name: string; rest: string[] } | null {
  const tokens = argv.slice();
  for (const len of [3, 2, 1]) {
    if (tokens.length < len) continue;
    const probe = 'federation ' + tokens.slice(0, len).join(' ');
    if (commandNames.includes(probe)) {
      return { name: probe, rest: tokens.slice(len) };
    }
  }
  return null;
}

function parseEndpointHostPort(endpoint?: string): { host?: string; port?: number } {
  if (!endpoint) return {};
  try {
    const normalized = endpoint.includes('://') ? endpoint : `ws://${endpoint}`;
    const url = new URL(normalized);
    const parsedPort = url.port ? Number(url.port) : undefined;
    return {
      host: url.hostname || undefined,
      port:
        parsedPort !== undefined && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
          ? parsedPort
          : undefined,
    };
  } catch {
    return {};
  }
}

export function makeContext(options: MakeContextOptions = {}): PluginContext {
  const noop = () => undefined;
  const serviceMap = new Map<string, unknown>();
  const endpointParts = parseEndpointHostPort(options.endpoint);
  const envPortRaw = process.env.FEDERATION_BIND_PORT;
  const envPort = envPortRaw !== undefined && envPortRaw.trim() !== '' ? Number(envPortRaw) : undefined;
  // Default bind address stays loopback (ADR-166 Phase 3d; CI asserts this line).
  const envDefaults = { bindHost: process.env.FEDERATION_BIND_HOST ?? '127.0.0.1' };
  const resolvedHost = options.host ?? endpointParts.host ?? envDefaults.bindHost;
  const resolvedPort =
    options.port ??
    endpointParts.port ??
    (envPort !== undefined && Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 8443);
  const resolvedEndpoint = options.endpoint ?? `ws://${resolvedHost}:${resolvedPort}`;
  const resolvedNodeId =
    options.nodeId?.trim() ||
    process.env.FEDERATION_NODE_ID?.trim() ||
    process.env.FEDERATION_NODE_NAME?.trim() ||
    undefined;

  const config: PluginContext['config'] = {
    nodeName: process.env.FEDERATION_NODE_NAME ?? hostname(),
    endpoint: resolvedEndpoint,
    complianceMode: options.complianceMode ?? 'none',
    defaultTrustLevel: process.env.FEDERATION_TRUST_LEVEL ?? 'untrusted',
  };
  if (resolvedNodeId) {
    config['nodeId'] = resolvedNodeId;
  }
  if (options.listen !== false) {
    config['host'] = resolvedHost;
    config['port'] = resolvedPort;
    config['bindHost'] = resolvedHost;
    config['bindPort'] = resolvedPort;
  }

  return {
    config,
    eventBus: { emit: noop, on: noop, off: noop, once: noop } as unknown as PluginContext['eventBus'],
    logger: {
      info: () => {},
      warn: (...a: unknown[]) => console.warn('[warn]', ...a),
      error: (...a: unknown[]) => console.error('[error]', ...a),
      debug: (...a: unknown[]) => process.env.DEBUG && console.error('[debug]', ...a),
    } as unknown as PluginContext['logger'],
    services: {
      get: <T>(name: string) => serviceMap.get(name) as T | undefined,
      register: <T>(name: string, service: T) => { serviceMap.set(name, service); },
      has: (name: string) => serviceMap.has(name),
      getServiceNames: () => Array.from(serviceMap.keys()),
    },
  };
}

export function formatCommandHelp(cmd: CLICommandDefinition): string {
  const subcommand = cmd.name.replace(/^federation /, '');
  const argUsage = (cmd.arguments ?? [])
    .map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`))
    .join(' ');
  const lines: string[] = [
    `ruflo-federation ${subcommand} — ${cmd.description}`,
    '',
    `Usage: ruflo-federation ${subcommand}${argUsage ? ` ${argUsage}` : ''} [options]`,
  ];
  if ((cmd.arguments?.length ?? 0) > 0) {
    lines.push('', 'Arguments:');
    for (const a of cmd.arguments!) {
      lines.push(`  ${a.name.padEnd(20)} ${a.description}${a.required ? ' (required)' : ''}`);
    }
  }
  if ((cmd.options?.length ?? 0) > 0) {
    lines.push('', 'Options:');
    for (const o of cmd.options!) {
      const flag = o.short ? `-${o.short}, --${o.name}` : `    --${o.name}`;
      const tags: string[] = [];
      if (o.required) tags.push('required');
      if (o.default !== undefined) tags.push(`default: ${String(o.default)}`);
      const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
      lines.push(`  ${flag.padEnd(22)} ${o.description}${suffix}`);
    }
  }
  lines.push('', '  -h, --help             Show this help message');
  return lines.join('\n');
}

export function printHelp(commandNames: string[]): void {
  console.log('ruflo-federation — Cross-installation agent federation CLI');
  console.log('');
  console.log('Usage: ruflo-federation <subcommand> [options]');
  console.log('');
  console.log('Config (via .env or env vars):');
  console.log('  FEDERATION_NODE_ID, FEDERATION_NODE_NAME, FEDERATION_BIND_HOST, FEDERATION_BIND_PORT, FEDERATION_TRUST_LEVEL');
  console.log('');
  console.log('Subcommands:');
  for (const n of commandNames) {
    console.log('  ' + n.replace(/^federation /, ''));
  }
  console.log('');
  console.log('Run "ruflo-federation <subcommand> --help" for command-specific options.');
}

export async function runCli(argv: string[]): Promise<number> {
  loadDotenv();

  const plugin = new AgentFederationPlugin();
  const commands = plugin.registerCLICommands();
  const commandNames = commands.map((c) => c.name);

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    printHelp(commandNames);
    return 0;
  }

  const resolved = resolveCommand(argv, commandNames);
  if (!resolved) {
    console.error('Unknown subcommand: ' + argv.join(' '));
    console.error('Run "ruflo-federation --help" to list available subcommands.');
    return 1;
  }

  const cmd = commands.find((c) => c.name === resolved.name)!;
  const rawArgs = parseArgs(resolved.rest);
  if (rawArgs['help'] === true || rawArgs['h'] === true) {
    console.log(formatCommandHelp(cmd));
    return 0;
  }

  const { args, error: metaError } = applyCommandMetadata(rawArgs, cmd);
  if (metaError) {
    console.error(`Error: ${metaError}`);
    return 1;
  }

  const validationError = validateCommandArgs(args, cmd);
  if (validationError) {
    console.error(`Error: ${validationError}`);
    return 1;
  }

  const context = makeContext({
    nodeId: typeof args['node-id'] === 'string' ? args['node-id'] : undefined,
    endpoint: typeof args['endpoint'] === 'string' ? args['endpoint'] : undefined,
    host: typeof args['host'] === 'string' ? args['host'] : undefined,
    port: typeof args['port'] === 'number' ? args['port'] : undefined,
    complianceMode: typeof args['compliance'] === 'string' ? args['compliance'] : undefined,
    listen: cmd.name === 'federation serve',
  });

  await plugin.initialize(context);
  try {
    const prevExitCode = process.exitCode;
    await cmd.handler(args as never);
    if (process.exitCode !== undefined && process.exitCode !== prevExitCode && process.exitCode !== 0) {
      return Number(process.exitCode);
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('Error: ' + msg);
    return 1;
  } finally {
    await plugin.shutdown();
  }
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  runCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('Fatal: ' + (err instanceof Error ? err.message : String(err)));
      process.exit(1);
    });
}
