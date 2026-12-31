#!/usr/bin/env node
'use strict';

/**
 * .mcp.json's command/args are static strings, so they can't run
 * resolution logic inline. This launcher exists to do that work before
 * exec'ing the real server: it resolves the person's own @claude-flow/cli
 * install (never one inside the opened project, see resolveLocalCliBin) and
 * runs its MCP server directly (`<bin>/cli.js mcp start`), falling back to
 * `npx -y @claude-flow/cli@latest mcp start`, isolated from the project,
 * only when no install resolves.
 *
 * Without this, plugins/ruflo-core/.mcp.json's `npx -y
 * @claude-flow/cli@latest` always re-resolved to whatever was newest on
 * the registry, independent of — and frequently diverging from — any
 * version a user separately pinned via `npm install @claude-flow/cli`
 * (ADR-382 Gap 3 / issue #2971).
 *
 * The dist/src/index.js existence guard mirrors
 * .claude/helpers/hook-handler.cjs's resolveCliBinForHook(): a
 * marketplace-plugin checkout is installed by `git clone`/`git pull`
 * with no build step, so bin/cli.js can be present on disk while
 * importing dist/src/index.js throws ERR_MODULE_NOT_FOUND on every real
 * command. Checking for dist/ alongside bin/ prevents that doomed
 * candidate from winning ahead of a real local install or the npx
 * fallback. RUFLO_MCP_CLI_OVERRIDE can pin a built bin/cli.js when
 * an install lives outside the standard project or global npm layouts;
 * RUFLO_MCP_SKIP_NPX=1 rejects an unpinned fallback.
 *
 * A resolved local CLI is run in THIS process (argv rewritten to the exact
 * `<node> <bin>/cli.js mcp start` the child used to receive) rather than in
 * a spawned child. The child-process hop cost every Claude Code session a
 * second, otherwise idle node.exe (~21 MB private / ~60 MB working set on
 * Windows) plus a second node startup. Stdio, env, cwd and signals are the
 * same process's, so the server sees an identical environment.
 * RUFLO_MCP_SPAWN=1 restores the old child-process behaviour.
 *
 * RUFLO_LAUNCH_SURFACE=plugin is set (unless already set) so the CLI's funnel
 * fetch can count plugin-only users; the CLI only accepts values from a closed
 * allowlist (funnel/message-transport.ts). Inherited by every launch path.
 */

const { existsSync, statSync, mkdirSync } = require('fs');
const { join, dirname, resolve, isAbsolute, delimiter, parse, relative } = require('path');
const { spawn } = require('child_process');
const os = require('os');
const { pathToFileURL } = require('url');

const MCP_ARGS = ['mcp', 'start'];

function comparablePath(p) {
  // resolve() normalises separators and drops trailing slashes (except on a root).
  const r = resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/**
 * A directory that cannot be a project root: a filesystem root ('/', 'C:\')
 * or the user's home directory. Home is compared against os.homedir() as well
 * as $HOME/$USERPROFILE because $HOME is normally unset on Windows, which made
 * a $HOME-only guard a no-op there.
 */
function isNonProjectDir(dir, home, env = process.env) {
  const target = comparablePath(dir);
  if (target === comparablePath(parse(target).root)) return true;
  for (const h of [home, env.HOME, env.USERPROFILE]) {
    if (h && comparablePath(h) === target) return true;
  }
  return false;
}

function isDirectory(dir) {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The directory the MCP server should treat as the project. Claude Code
 * exposes the session's project as CLAUDE_PROJECT_DIR; an explicit
 * CLAUDE_FLOW_CWD is honoured next; the launcher's own cwd is the
 * backwards-compatible fallback. Home/root/missing values are skipped so a
 * stale global variable cannot redirect every session into ~/.claude-flow.
 */
function resolveProjectDir(env = process.env, cwd = process.cwd(), home = os.homedir()) {
  for (const candidate of [env.CLAUDE_PROJECT_DIR, env.CLAUDE_FLOW_CWD]) {
    if (!candidate) continue;
    const dir = resolve(cwd, candidate);
    if (isDirectory(dir) && !isNonProjectDir(dir, home, env)) return dir;
  }
  return resolve(cwd);
}

function isRunnableCli(candidate) {
  try {
    const distEntry = join(dirname(candidate), '..', 'dist', 'src', 'index.js');
    return existsSync(candidate) && existsSync(distEntry);
  } catch {
    return false;
  }
}

function isInsideDir(child, parent) {
  const rel = relative(comparablePath(parent), comparablePath(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * The plugin registers this server at user level, so it starts for every
 * project the person opens, including ones they have not reviewed. The CLI
 * it runs therefore comes only from the person's own installs: an absolute
 * RUFLO_MCP_CLI_OVERRIDE, the marketplace checkout under home, or a global
 * install on PATH. Copies inside the opened project or its ancestors are read
 * only when the person opts in with RUFLO_MCP_TRUST_PROJECT_CLI=1 in their own
 * environment (e.g. a pinned `npm install @claude-flow/cli`, or a ruflo checkout).
 */
function trustsProjectCli(env = process.env) {
  return env.RUFLO_MCP_TRUST_PROJECT_CLI === '1';
}

function resolveLocalCliBin(cwd, home, env = process.env) {
  // An explicit pin must fail closed if it disappears; silently running
  // @latest instead would defeat the override's purpose. A relative value
  // would be read against the opened project, so only an absolute path counts.
  if (env.RUFLO_MCP_CLI_OVERRIDE) {
    const override = env.RUFLO_MCP_CLI_OVERRIDE;
    if (!isAbsolute(override) || !isRunnableCli(override)) {
      throw new Error(`RUFLO_MCP_CLI_OVERRIDE must be an absolute path to a built @claude-flow/cli bin: ${override}`);
    }
    return resolve(override);
  }

  const projectDir = resolve(cwd);
  const trustProject = trustsProjectCli(env);
  const candidates = [join(home, '.claude', 'plugins', 'marketplaces', 'ruflo', 'bin', 'cli.js')];
  if (trustProject) {
    // Node resolves node_modules from the current directory and its ancestors.
    // A literal cwd-only probe misses installs from every nested project dir.
    for (let dir = projectDir; ; dir = dirname(dir)) {
      candidates.push(
        join(dir, 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js'),
        join(dir, 'node_modules', 'ruflo', 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js'),
        join(dir, 'node_modules', 'ruflo', 'bin', 'cli.js'),
        join(dir, 'v3', '@claude-flow', 'cli', 'bin', 'cli.js'),
      );
      if (dirname(dir) === dir) break;
    }
  }

  // npm global installs live next to bin/ on POSIX and under the shim
  // directory on Windows. Probe PATH roots without spawning npm or npx.
  // A PATH entry inside the project (e.g. node_modules/.bin added by a
  // directory-env tool) is the project's choice, not a global install.
  for (const binDir of String(env.PATH || env.Path || '').split(delimiter)) {
    if (!isAbsolute(binDir)) continue;
    if (!trustProject && isInsideDir(binDir, projectDir)) continue;
    const modulesDir = process.platform === 'win32'
      ? join(binDir, 'node_modules')
      : join(binDir, '..', 'lib', 'node_modules');
    candidates.push(
      join(modulesDir, '@claude-flow', 'cli', 'bin', 'cli.js'),
      join(modulesDir, 'ruflo', 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js'),
      join(modulesDir, 'claude-flow', 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js'),
    );
  }
  for (const candidate of candidates) {
    if (isRunnableCli(candidate)) return candidate;
  }
  return null;
}

function buildLaunchSpec(localBin, env = process.env, projectDir = null) {
  // Start the server *in* the project and say so explicitly: tools built on
  // getProjectCwd() read CLAUDE_FLOW_CWD, tools that call process.cwd() read
  // the spawn cwd. Both must match the folder the CLI writes state to.
  const placement = projectDir
    ? { cwd: projectDir, env: { ...env, CLAUDE_FLOW_CWD: projectDir } }
    : {};
  if (localBin) {
    return { command: process.execPath, args: [localBin, ...MCP_ARGS], shell: false, ...placement };
  }
  if (env.RUFLO_MCP_SKIP_NPX === '1') {
    throw new Error('No built local CLI found and RUFLO_MCP_SKIP_NPX=1 forbids the @latest fallback');
  }
  // npx resolves a package from the nearest project (its node_modules/.bin,
  // dependency tree and .npmrc). The server still runs in the project, so
  // npm is pointed at a ruflo-owned prefix instead; same isolation as the
  // CLI's src/runtime/npx-isolation.ts.
  const npxArgs = ['-y', ...npxIsolationArgs(env), '@claude-flow/cli@latest', ...MCP_ARGS];
  const npxCli = process.platform === 'win32' ? windowsNpxCli() : null;
  if (npxCli) {
    return { command: process.execPath, args: [npxCli, ...npxArgs], shell: false, ...placement };
  }
  if (process.platform === 'win32') {
    // Windows .cmd shims need shell:true. The prefix paths can contain spaces,
    // so quote every argument for cmd.exe.
    return { command: 'npx.cmd', args: npxArgs.map((a) => `"${a}"`), shell: true, ...placement };
  }
  return { command: 'npx', args: npxArgs, shell: false, ...placement };
}

function userHome(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

/** npm's global config file when no prefix is forced: `<global prefix>/etc/npmrc`. */
function npmGlobalConfigPath(env = process.env, execPath = process.execPath) {
  const explicit = env.npm_config_globalconfig || env.NPM_CONFIG_GLOBALCONFIG;
  if (explicit) return explicit;
  const prefix = env.npm_config_global_prefix || env.npm_config_prefix || env.NPM_CONFIG_PREFIX || env.PREFIX
    || (process.platform === 'win32' ? dirname(execPath) : dirname(dirname(execPath)));
  return join(prefix, 'etc', 'npmrc');
}

/** Args placed before the package spec so npm never treats the project as its root. */
function npxIsolationArgs(env = process.env) {
  const dir = join(userHome(env), '.claude-flow', 'npx-prefix');
  try { mkdirSync(dir, { recursive: true }); } catch { /* npx reports a missing prefix itself */ }
  return ['--prefix', dir, '--globalconfig', npmGlobalConfigPath(env)];
}

/** npm's own npx entry next to node, so Windows can run it without cmd.exe. */
function windowsNpxCli(execPath = process.execPath) {
  const entry = join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  return existsSync(entry) ? entry : null;
}

function runInProcess(localBin, projectDir = null) {
  // Same placement the spawned child got from buildLaunchSpec(): run in the
  // project and advertise it via CLAUDE_FLOW_CWD, before the CLI is imported
  // (it reads both at import/start time).
  if (projectDir) {
    process.chdir(projectDir);
    process.env.CLAUDE_FLOW_CWD = projectDir;
  }
  // Same argv shape the spawned child saw: [node, <bin>/cli.js, 'mcp', 'start'].
  // cli.js decides MCP mode from process.argv and stdin at import time.
  process.argv = [process.execPath, localBin, ...MCP_ARGS];
  return import(pathToFileURL(localBin).href);
}

function isMissingModuleError(error) {
  return Boolean(error) && (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'MODULE_NOT_FOUND');
}

/**
 * isRunnableCli() only proves bin/cli.js and dist/src/index.js exist; it
 * cannot know every file cli.js imports. A stale dist/ (source newer than the
 * last build) therefore passes the guard and then throws on import. The text
 * below is what the person sees instead of a bare module path.
 */
function describeUnloadableCli(localBin, error, willFallBack) {
  const bin = resolve(localBin);
  const inRepo = /[\\/]v3[\\/]@claude-flow[\\/]cli[\\/]bin[\\/]cli\.js$/i.test(bin);
  const lines = [`[mcp-launch] could not load ${bin}: ${error && error.message}`];
  if (inRepo) {
    lines.push(
      'You are running inside a ruflo checkout, so its v3/@claude-flow/cli was picked as the local CLI,',
      'but its dist/ build is missing files (it is older than src/). To use it, rebuild:',
      '  cd v3/@claude-flow/cli && pnpm install && pnpm run build',
      'or start Claude Code outside the ruflo repo to use an installed @claude-flow/cli instead.',
    );
  } else {
    lines.push('That local @claude-flow/cli install is incomplete; reinstall or rebuild it.');
  }
  lines.push(willFallBack
    ? 'Falling back to `npx -y @claude-flow/cli@latest mcp start` for this session.'
    : 'Not falling back to @latest.');
  return lines.join('\n') + '\n';
}

/**
 * Called when the in-process import of a resolved local CLI throws. A pinned
 * RUFLO_MCP_CLI_OVERRIDE still fails closed, as does RUFLO_MCP_SKIP_NPX=1;
 * otherwise a missing-module failure (stale or partial build) degrades to the
 * npx fallback so the MCP server still comes up. The import fails before the
 * CLI touches stdio, so starting a second server cannot interleave output.
 */
function recoverFromLoadFailure(localBin, error, projectDir, env = process.env, deps = {}) {
  const run = deps.run || launch;
  const exit = deps.exit || ((code) => process.exit(code));
  const canFallBack = isMissingModuleError(error)
    && !env.RUFLO_MCP_CLI_OVERRIDE
    && env.RUFLO_MCP_SKIP_NPX !== '1';
  process.stderr.write(describeUnloadableCli(localBin, error, canFallBack));
  if (!canFallBack) return exit(1);
  return run(buildLaunchSpec(null, env, projectDir));
}

function launch({ command, args, shell, cwd, env }) {
  const child = spawn(command, args, { stdio: 'inherit', env: env || process.env, shell, cwd });

  // Forward termination signals so Claude Code can stop the MCP server the
  // same way it would if it had spawned the real binary directly.
  const forward = (signal) => child.kill(signal);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, forward);
  }

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code === null ? 1 : code);
    }
  });
  child.on('error', (err) => {
    process.stderr.write(`[mcp-launch] failed to start ${command}: ${err.message}\n`);
    process.exit(1);
  });
}

if (require.main === module) {
  try {
    if (!process.env.RUFLO_LAUNCH_SURFACE) process.env.RUFLO_LAUNCH_SURFACE = 'plugin'; // counts plugin users in the funnel (see header)
    const home = os.homedir();
    const projectDir = resolveProjectDir(process.env, process.cwd(), home);
    if (isNonProjectDir(projectDir, home)) {
      // stderr only: stdout is the MCP stdio channel.
      process.stderr.write(
        `[mcp-launch] warning: no project directory (session started in ${projectDir}); ` +
        'MCP state will be kept there, not in folders CLI commands run from. ' +
        'Start Claude Code inside the project or set CLAUDE_FLOW_CWD.\n',
      );
    }
    const localBin = resolveLocalCliBin(projectDir, home);
    if (localBin && process.env.RUFLO_MCP_SPAWN !== '1') {
      runInProcess(localBin, projectDir).catch((error) => {
        try {
          recoverFromLoadFailure(localBin, error, projectDir);
        } catch (recoveryError) {
          process.stderr.write(`[mcp-launch] ${recoveryError.message}\n`);
          process.exit(1);
        }
      });
    } else {
      launch(buildLaunchSpec(localBin, process.env, projectDir));
    }
  } catch (error) {
    process.stderr.write(`[mcp-launch] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  resolveLocalCliBin, resolveProjectDir, isNonProjectDir, buildLaunchSpec, runInProcess, npxIsolationArgs,
  isMissingModuleError, describeUnloadableCli, recoverFromLoadFailure, MCP_ARGS,
};
