/**
 * Command resolution for SafeExecutor.
 *
 * An allowlist entry names a program, not a file name. Two entry forms are
 * accepted:
 * - a bare name (`git`), which only ever resolves through trusted PATH
 *   entries: absolute directories outside the executor's working directory;
 * - an absolute path (`/usr/bin/git`), which authorises exactly that path.
 *
 * A command containing a path separator is accepted only when it is an
 * absolute path that is itself on the allowlist. Matching a path by its
 * basename would let `./git`, `node_modules/.bin/git` or `/tmp/x/git` run in
 * place of the real `git`.
 *
 * @module v3/security/command-resolver
 */

import * as fs from 'fs';
import * as path from 'path';

/** Suffixes Windows appends when it looks a program up. */
const WINDOWS_EXEC_SUFFIX = /\.(exe|com|cmd|bat)$/i;

/**
 * Extensions tried for a bare name on Windows. `.cmd`/`.bat` are left out on
 * purpose: Node refuses to run them without a shell, and SafeExecutor never
 * uses a shell.
 */
const WINDOWS_RESOLVE_EXTENSIONS = ['.exe', '.com'];

export type AllowlistEntryKind = 'name' | 'path' | 'invalid';

export interface ResolveOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

function isWindows(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32';
}

/** True when the command is anything other than a bare program name. */
export function hasPathComponent(command: string): boolean {
  return command.includes('/') || command.includes('\\') || path.isAbsolute(command);
}

/**
 * Normalises a bare program name for comparison. Windows file names are
 * case-insensitive and the executable suffix is optional there, so `GIT.EXE`
 * and `git` name the same program; elsewhere names compare exactly.
 */
export function normalizeName(name: string, platform?: NodeJS.Platform): string {
  if (!isWindows(platform)) return name;
  return name.toLowerCase().replace(WINDOWS_EXEC_SUFFIX, '');
}

function normalizeAbsolute(p: string, platform?: NodeJS.Platform): string {
  const resolved = path.resolve(p);
  return isWindows(platform) ? resolved.toLowerCase() : resolved;
}

export function classifyEntry(entry: string): AllowlistEntryKind {
  if (typeof entry !== 'string' || entry.length === 0 || entry.includes('\0')) {
    return 'invalid';
  }
  if (!hasPathComponent(entry)) return 'name';
  return path.isAbsolute(entry) ? 'path' : 'invalid';
}

/** The program name an entry or command refers to, for denylist checks. */
export function programName(command: string, platform?: NodeJS.Platform): string {
  return normalizeName(path.basename(command), platform);
}

/**
 * Whether `command` is authorised by `allowlist`. Bare names match bare
 * entries; absolute paths match identical absolute entries; anything else
 * (relative paths, basename look-alikes) is refused.
 */
export function matchesAllowlist(
  command: string,
  allowlist: readonly string[],
  platform?: NodeJS.Platform,
): boolean {
  if (typeof command !== 'string' || command.length === 0 || command.includes('\0')) {
    return false;
  }

  if (hasPathComponent(command)) {
    if (!path.isAbsolute(command)) return false;
    const wanted = normalizeAbsolute(command, platform);
    return allowlist.some(
      entry => classifyEntry(entry) === 'path' && normalizeAbsolute(entry, platform) === wanted,
    );
  }

  const wanted = normalizeName(command, platform);
  return allowlist.some(
    entry => classifyEntry(entry) === 'name' && normalizeName(entry, platform) === wanted,
  );
}

function readPathVariable(env: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string {
  if (!isWindows(platform)) return env.PATH ?? '';
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH');
  return key ? env[key] ?? '' : '';
}

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function isWithin(child: string, parent: string, platform?: NodeJS.Platform): boolean {
  const a = isWindows(platform) ? child.toLowerCase() : child;
  const b = isWindows(platform) ? parent.toLowerCase() : parent;
  const rel = path.relative(b, a);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

function isFilesystemRoot(p: string): boolean {
  return path.dirname(p) === p;
}

/**
 * npm, npx and pnpm prepend `node_modules/.bin` for the package and every
 * ancestor directory, and any dependency can place a file there via its
 * `bin` field. Such directories are package-controlled wherever they sit.
 */
function isPackageBinDir(dir: string): boolean {
  return dir.split(/[\\/]+/).some(segment => segment.toLowerCase() === 'node_modules');
}

/**
 * PATH directories a bare name may resolve through: absolute, not inside the
 * working directory (which the project controls) and not a `node_modules`
 * directory. Empty and relative entries would search the working directory,
 * so they are dropped.
 */
export function trustedSearchPath(options: ResolveOptions): string[] {
  const { platform } = options;
  const cwd = path.resolve(options.cwd);
  const cwdReal = realpathOrSelf(cwd);
  const guardCwd = !isFilesystemRoot(cwd);

  return readPathVariable(options.env, platform)
    .split(path.delimiter)
    .filter(dir => dir.length > 0 && path.isAbsolute(dir))
    .filter(dir => !isPackageBinDir(dir) && !isPackageBinDir(realpathOrSelf(dir)))
    .filter(dir => {
      if (!guardCwd) return true;
      const resolved = path.resolve(dir);
      return !isWithin(resolved, cwd, platform) && !isWithin(realpathOrSelf(resolved), cwdReal, platform);
    });
}

function isExecutableFile(candidate: string, platform?: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (!isWindows(platform)) fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateNames(name: string, platform?: NodeJS.Platform): string[] {
  if (!isWindows(platform)) return [name];
  if (/\.(exe|com)$/i.test(name)) return [name];
  return WINDOWS_RESOLVE_EXTENSIONS.map(ext => name + ext);
}

/**
 * Resolves an already-authorised command to the absolute path to execute.
 * Absolute commands are returned unchanged; bare names are looked up in the
 * trusted search path only. Returns null when nothing trusted matches.
 */
export function resolveCommand(command: string, options: ResolveOptions): string | null {
  if (path.isAbsolute(command)) return command;
  if (hasPathComponent(command)) return null;

  for (const dir of trustedSearchPath(options)) {
    for (const name of candidateNames(command, options.platform)) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, options.platform)) return candidate;
    }
  }
  return null;
}
