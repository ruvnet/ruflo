/**
 * Read-only argument policy for SafeExecutor.
 *
 * Allowing a command by name is not enough to keep an executor read-only:
 * `find -delete`, `find -exec rm`, `git clean`, `git checkout --` and
 * `git diff --output=<file>` all remove or overwrite files. This module is an
 * allowlist: each command has an explicit policy, and anything a policy does
 * not recognise is refused.
 *
 * @module v3/security/read-only-policy
 */

/** Returns a reason when the call is not read-only, or null when it is. */
export type ReadOnlyArgPolicy = (args: readonly string[]) => string | null;

/** Commands whose every argument form only reads (or only prints). */
const PURE_READ: ReadOnlyArgPolicy = () => null;

/**
 * `find` options and tests that only select or print. Everything else
 * (-delete, -exec, -execdir, -ok, -okdir, -fprint, -fprint0, -fprintf, -fls,
 * and any option added in future) is refused.
 */
const FIND_READ_OPTIONS: ReadonlySet<string> = new Set([
  '-H', '-L', '-P', '-O0', '-O1', '-O2', '-O3',
  '-a', '-and', '-o', '-or', '-not',
  '-amin', '-anewer', '-atime', '-cmin', '-cnewer', '-ctime', '-mmin', '-mtime', '-newer',
  '-empty', '-executable', '-readable', '-writable', '-false', '-true',
  '-fstype', '-gid', '-group', '-nogroup', '-nouser', '-uid', '-user',
  '-ilname', '-iname', '-inum', '-ipath', '-iregex', '-iwholename',
  '-links', '-lname', '-name', '-path', '-perm', '-regex', '-samefile',
  '-size', '-type', '-xtype', '-wholename',
  '-depth', '-maxdepth', '-mindepth', '-mount', '-xdev', '-follow',
  '-noleaf', '-regextype', '-daystart', '-ignore_readdir_race', '-noignore_readdir_race',
  '-print', '-print0', '-printf', '-ls', '-prune', '-quit',
  '-help', '--help', '-version', '--version',
]);

const findPolicy: ReadOnlyArgPolicy = (args) => {
  for (const arg of args) {
    if (arg.startsWith('-') && !FIND_READ_OPTIONS.has(arg)) {
      return `find option not permitted in read-only mode: ${arg}`;
    }
  }
  return null;
};

/** git subcommands that read the repository without changing files or refs. */
const GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status', 'log', 'show', 'diff', 'blame', 'annotate', 'shortlog', 'describe',
  'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'cat-file', 'grep',
  'merge-base', 'name-rev', 'show-ref', 'for-each-ref', 'count-objects',
  'whatchanged', 'version',
]);

/**
 * Long options accepted after a read subcommand, matched exactly on the name
 * before `=`. Exact matching matters: git accepts unique abbreviations, so a
 * prefix such as `--open=rm` would otherwise reach `--open-files-in-pager`.
 * Options that write a file or run another program (`--output`,
 * `--open-files-in-pager`, `--ext-diff`, `--textconv`, `--filters`, `--help`)
 * are deliberately absent.
 */
const GIT_READ_LONG_OPTIONS: ReadonlySet<string> = new Set([
  // log / show / rev-list / shortlog
  'format', 'pretty', 'oneline', 'abbrev-commit', 'no-abbrev-commit', 'abbrev', 'graph', 'decorate',
  'no-decorate', 'all', 'branches', 'tags', 'remotes', 'since', 'until', 'after', 'before', 'author',
  'committer', 'grep', 'all-match', 'max-count', 'skip', 'reverse', 'first-parent', 'no-merges',
  'merges', 'follow', 'date', 'relative-date', 'topo-order', 'date-order', 'author-date-order',
  'left-right', 'cherry-pick', 'boundary', 'ancestry-path', 'simplify-by-decoration', 'source',
  'show-signature', 'count', 'summary', 'numbered', 'email', 'no-walk',
  // diff output
  'patch', 'no-patch', 'unified', 'stat', 'numstat', 'shortstat', 'dirstat', 'name-only',
  'name-status', 'raw', 'cached', 'staged', 'merge-base', 'no-renames', 'find-renames',
  'find-copies', 'diff-filter', 'ignore-all-space', 'ignore-space-change', 'ignore-blank-lines',
  'word-diff', 'minimal', 'histogram', 'patience', 'exit-code', 'check', 'no-ext-diff',
  'no-textconv', 'no-color', 'color', 'full-index', 'binary', 'relative', 'no-relative', 'text',
  // status / ls-files / ls-tree / cat-file
  'short', 'long', 'porcelain', 'branch', 'untracked-files', 'ignored', 'ignore-submodules',
  'others', 'modified', 'deleted', 'exclude-standard', 'exclude', 'full-name', 'full-tree',
  'stage', 'error-unmatch', 'null', 'batch-check', 'name-only',
  // grep
  'line-number', 'files-with-matches', 'files-without-match', 'ignore-case', 'word-regexp',
  'extended-regexp', 'fixed-strings', 'perl-regexp', 'basic-regexp', 'invert-match', 'recursive',
  'max-depth', 'heading', 'break', 'untracked', 'no-index', 'only-matching', 'show-function',
  'function-context', 'and', 'or', 'not', 'all-match', 'quiet', 'column',
  // rev-parse / describe / show-ref / for-each-ref / name-rev / merge-base / blame
  'verify', 'symbolic', 'symbolic-full-name', 'abbrev-ref', 'show-toplevel', 'show-prefix',
  'show-cdup', 'is-inside-work-tree', 'is-bare-repository', 'git-dir', 'absolute-git-dir',
  'contains', 'points-at', 'sort', 'heads', 'is-ancestor', 'fork-point', 'octopus', 'name-only',
  'always', 'dirty', 'exact-match', 'long', 'first-parent', 'match', 'line-porcelain',
  'show-email', 'show-name', 'show-number', 'show-stats', 'root', 'incremental',
]);

/**
 * Short option letters accepted after a read subcommand. Every character of a
 * short cluster must be a listed letter or part of an attached numeric value
 * (`-n5`, `-U3`, `-L1,5`, `-M50%`), so a bundle such as `-nOrm` cannot smuggle
 * in grep's `-O<pager>`.
 */
const GIT_READ_SHORT_CHARS = /^[aAbBcCdDeEfFGhHiIklLmMnopPqrRsStuUvwWxXz0-9,.%:]+$/;

function gitOptionViolation(arg: string): string | null {
  if (arg.startsWith('--')) {
    const name = arg.slice(2).split('=', 1)[0];
    return GIT_READ_LONG_OPTIONS.has(name) ? null : `git option not permitted in read-only mode: ${arg}`;
  }
  if (arg.startsWith('-') && arg.length > 1) {
    return GIT_READ_SHORT_CHARS.test(arg.slice(1)) ? null : `git option not permitted in read-only mode: ${arg}`;
  }
  return null;
}

const gitPolicy: ReadOnlyArgPolicy = (args) => {
  const [subcommand, ...rest] = args;
  if (subcommand === undefined) return 'git requires a read-only subcommand';
  // Global options (-c, -C, --git-dir, --exec-path, ...) can redirect git or
  // run configured programs, so the first argument must be the subcommand.
  if (subcommand === '--version') return rest.length === 0 ? null : 'git --version takes no arguments';
  if (!GIT_READ_SUBCOMMANDS.has(subcommand)) {
    return `git subcommand not permitted in read-only mode: ${subcommand}`;
  }
  for (const arg of rest) {
    if (arg === '--') break;
    const reason = gitOptionViolation(arg);
    if (reason !== null) return reason;
  }
  return null;
};

/** The read-only command set and its per-command argument policies. */
export const READ_ONLY_POLICIES: Readonly<Record<string, ReadOnlyArgPolicy>> = Object.freeze({
  cat: PURE_READ,
  head: PURE_READ,
  tail: PURE_READ,
  ls: PURE_READ,
  grep: PURE_READ,
  which: PURE_READ,
  echo: PURE_READ,
  find: findPolicy,
  git: gitPolicy,
});

/**
 * Checks a call against the read-only policies. A command without a policy is
 * refused, so widening the command list cannot bypass the check.
 */
export function readOnlyViolation(commandBasename: string, args: readonly string[]): string | null {
  const policy = Object.prototype.hasOwnProperty.call(READ_ONLY_POLICIES, commandBasename)
    ? READ_ONLY_POLICIES[commandBasename]
    : undefined;
  if (!policy) return `command not permitted in read-only mode: ${commandBasename}`;
  return policy(args);
}
