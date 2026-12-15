import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { RUFLO_CLI_PKG, resolveRufloCli } from './_ruflo-cli.mjs';

/**
 * How to run npm's own `npx` / `npm` (`bin`) without a shell: `{ command, args }`.
 * POSIX: `bin` itself, as before. win32: npm exposes them as .cmd shims, which
 * Node cannot spawn without cmd.exe, so run `node <npm>/bin/<bin>-cli.js`: the
 * npm next to the running node, else the one in an absolute PATH dir holding
 * `<bin>.cmd` (relative entries, i.e. the working directory, are never
 * searched); null when neither exists. `env` / `platform` / `execPath` are
 * parameters so the win32 branch is testable anywhere.
 */
export function resolveNpmBinLaunch(bin, env = process.env, platform = process.platform, execPath = process.execPath) {
  if (platform !== 'win32') return { command: bin, args: [] };
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  const prefixes = String((pathKey && env[pathKey]) || '')
    .split(';')
    .filter((d) => isAbsolute(d) && existsSync(join(d, `${bin}.cmd`)));
  for (const dir of [dirname(execPath), ...prefixes]) {
    const entry = join(dir, 'node_modules', 'npm', 'bin', `${bin}-cli.js`);
    try {
      if (statSync(entry).isFile()) return { command: execPath, args: [entry] };
    } catch { /* not this one */ }
  }
  return null;
}

/** spawnSync's own result shape for a command that does not exist. */
function npxNotFound() {
  const error = Object.assign(
    new Error('spawnSync npx ENOENT: no npm next to node and no npx.cmd in an absolute PATH directory'),
    { code: 'ENOENT', errno: -4058, syscall: 'spawnSync npx', path: 'npx' },
  );
  return { pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null, error };
}

/**
 * `npx -y <args>` (or the installed ruflo CLI for `@claude-flow/cli@latest`),
 * never through a shell, whatever `options.shell` says. The argv carries caller
 * and stored data (outcome.mjs's task, track.mjs's `--value <JSON>` built from
 * the transcript, keys read back from `memory list`); cmd.exe would get it
 * joined unquoted, split it at spaces and run the text after an unquoted `&`
 * as a second command.
 */
export function spawnNpxSync(args, options = {}) {
  const npxArgs = args[0] === '-y' ? args : ['-y', ...args];
  const { shell: _ignoredShell, ...safeOptions } = options;
  // #3558: `@claude-flow/cli@latest` runs the ruflo CLI already installed on
  // this machine when there is one (_ruflo-cli.mjs); npx is the fallback.
  // CLI_CORE=1's `@claude-flow/cli-core@alpha` still goes through npx.
  const cli = npxArgs[1] === RUFLO_CLI_PKG ? resolveRufloCli() : null;
  if (cli) {
    return spawnSync(cli.command, [...cli.args, ...npxArgs.slice(2)], { ...safeOptions, shell: false });
  }
  // win32 with no npx-cli.js found: report ENOENT rather than spawn a bare
  // `npx`, which leaves the lookup to the OS.
  const npx = resolveNpmBinLaunch('npx', safeOptions.env ?? process.env);
  if (!npx) return npxNotFound();
  return spawnSync(npx.command, [...npx.args, ...npxArgs], { ...safeOptions, shell: false });
}
