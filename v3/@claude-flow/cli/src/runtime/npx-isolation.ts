/**
 * `npx` resolves a package from the nearest project: its `node_modules/.bin`,
 * its dependency tree and its `.npmrc`. MCP tools and CLI commands spawn
 * `npx <pkg>` from the working directory, which is the repository the user opened.
 * `--prefix <dir>` makes npm use a ruflo-owned, empty directory as the project
 * instead. The child process still runs in the original working directory.
 *
 * npm derives its global config path from the prefix, so `--globalconfig` is
 * passed explicitly to keep the user's global npmrc (registry, proxy, CA).
 * The user config (`~/.npmrc`) and the npx cache are unaffected.
 */
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveNpmLaunch, resolveNpxLaunch } from './browser-command.js';

export function npxPrefixDir(home: string = homedir()): string {
  return join(home, '.claude-flow', 'npx-prefix');
}

/** Where ruflo installs a missing optional package; never the opened project. */
export function autoInstallDir(home: string = homedir()): string {
  return join(home, '.claude-flow', 'auto-install');
}

/** npm's global config file when no prefix is forced: `<global prefix>/etc/npmrc`. */
export function npmGlobalConfigPath(env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): string {
  const explicit = env.npm_config_globalconfig || env.NPM_CONFIG_GLOBALCONFIG;
  if (explicit) return explicit;
  const prefix = env.npm_config_global_prefix || env.npm_config_prefix || env.NPM_CONFIG_PREFIX || env.PREFIX
    || (process.platform === 'win32' ? dirname(execPath) : dirname(dirname(execPath)));
  return join(prefix, 'etc', 'npmrc');
}

/** Args to place before the package spec in every tool-time `npx` call. */
export function npxIsolationArgs(home: string = homedir()): string[] {
  const dir = npxPrefixDir(home);
  try { mkdirSync(dir, { recursive: true }); } catch { /* npx reports a missing prefix itself */ }
  return ['--prefix', dir, '--globalconfig', npmGlobalConfigPath()];
}

/**
 * Command and argv for running a package through npx without consulting the
 * working directory. Spawn it without a shell: on Windows npx is started as
 * `node npx-cli.js`, so arguments never pass through cmd.exe. Null when npx
 * cannot be found that way.
 */
export function isolatedNpx(args: string[]): { command: string; args: string[] } | null {
  const npx = resolveNpxLaunch();
  return npx && { command: npx.command, args: [...npx.argsPrefix, ...npxIsolationArgs(), ...args] };
}

/**
 * Same isolation for `npm install <spec>`, into {@link autoInstallDir}. Lifecycle
 * scripts are off: the package and its dependency tree are loaded as libraries,
 * so nothing they ship needs to run at install time.
 */
export function isolatedInstallArgs(spec: string, home: string = homedir()): string[] {
  const dir = autoInstallDir(home);
  mkdirSync(dir, { recursive: true });
  return ['install', '--prefix', dir, '--globalconfig', npmGlobalConfigPath(), spec, '--no-save', '--ignore-scripts'];
}

/** Command and argv for that install, started the way {@link isolatedNpx} starts npx. Null when npm cannot be found. */
export function isolatedInstall(spec: string, home: string = homedir()): { command: string; args: string[] } | null {
  const npm = resolveNpmLaunch();
  return npm && { command: npm.command, args: [...npm.argsPrefix, ...isolatedInstallArgs(spec, home)] };
}
