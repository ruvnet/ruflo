/**
 * Keep init/upgrade/refresh writes inside the project they target.
 *
 * The project may be a freshly cloned repository whose `.claude/`,
 * `.claude-flow/`, `CLAUDE.md`, `.mcp.json` and friends are links chosen by
 * whoever published it. `writeFileSync`, `copyFileSync`, `mkdirSync`,
 * `chmodSync` and `appendFileSync` all follow links, so every write into the
 * project first checks that the path - each existing component and the target
 * itself - resolves inside the real project root. A link that stays inside the
 * project still works; one that leaves it, or that cannot be resolved (a
 * dangling link would make the write create its outside target), is refused.
 */

import * as fs from 'fs';
import * as path from 'path';

export class ProjectWriteRefusedError extends Error {
  readonly code = 'PROJECT_WRITE_OUTSIDE_ROOT';
  constructor(readonly target: string, readonly root: string, reason: string) {
    super(`Refusing to write ${target}: ${reason} (project root ${root}). Remove or replace the link and retry.`);
    this.name = 'ProjectWriteRefusedError';
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function lstatOrNull(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); } catch { return null; }
}

/**
 * Throw unless writing `target` stays inside `root`. `target` must be inside
 * `root` lexically; every existing component below the root (including the
 * target) that is a link must resolve inside the real root.
 */
export function assertProjectWritePath(root: string, target: string): void {
  const absRoot = path.resolve(root);
  const absTarget = path.resolve(absRoot, target);
  if (!isInside(absRoot, absTarget)) {
    throw new ProjectWriteRefusedError(absTarget, absRoot, 'path is outside the project');
  }
  let realRoot: string;
  try { realRoot = fs.realpathSync(absRoot); } catch { return; /* root not created yet: nothing to follow */ }

  const parts = path.relative(absRoot, absTarget).split(path.sep).filter(Boolean);
  let current = realRoot;
  for (const part of parts) {
    const next = path.join(current, part);
    const stat = lstatOrNull(next);
    if (!stat) return; // rest is created fresh under a real in-project directory
    if (stat.isSymbolicLink()) {
      let resolved: string;
      try { resolved = fs.realpathSync(next); } catch {
        throw new ProjectWriteRefusedError(absTarget, absRoot, `${next} is a link that does not resolve`);
      }
      if (!isInside(realRoot, resolved)) {
        throw new ProjectWriteRefusedError(absTarget, absRoot, `${next} links outside the project`);
      }
      current = resolved;
    } else {
      current = next;
    }
  }
}

/**
 * {@link assertProjectWritePath} for `dir` and every link already inside it,
 * for a recursive copy that may land on files planted under `dir`.
 */
export function assertProjectTreeWritable(root: string, dir: string): void {
  assertProjectWritePath(root, dir);
  const walk = (current: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isSymbolicLink()) assertProjectWritePath(root, child);
      else if (entry.isDirectory()) walk(child);
    }
  };
  const stat = lstatOrNull(dir);
  if (stat?.isDirectory()) walk(dir);
}

/** Non-throwing form of {@link assertProjectWritePath}. */
export function isProjectWritePathSafe(root: string, target: string): boolean {
  try { assertProjectWritePath(root, target); return true; } catch { return false; }
}

// Roots of the init/upgrade runs in progress. A guarded write whose path is
// lexically under one of them is checked against it; anything else (the
// global ~/.claude files init writes on purpose) passes through unchanged.
// Each root also collects the refusals raised under it, so a refusal that a
// best-effort `try {} catch {}` swallowed still fails the run.
interface ActiveRoot { depth: number; refusals: string[] }
const activeRoots = new Map<string, ActiveRoot>();

/**
 * Run `fn` with guarded writes checked against `root`. Returns the refusals
 * raised during the run (nested calls for the same root share one list; only
 * the outermost call returns it).
 */
export async function withProjectWriteRoot<T>(
  root: string,
  fn: () => Promise<T>,
): Promise<{ value: T; refusals: string[] }> {
  const key = path.resolve(root);
  const entry = activeRoots.get(key) ?? { depth: 0, refusals: [] };
  entry.depth++;
  activeRoots.set(key, entry);
  try {
    const value = await fn();
    return { value, refusals: entry.depth === 1 ? [...new Set(entry.refusals)] : [] };
  } finally {
    entry.depth--;
    if (entry.depth <= 0) activeRoots.delete(key);
  }
}

function guard(target: fs.PathLike, tree = false): void {
  const abs = path.resolve(String(target));
  let best: string | null = null;
  for (const root of activeRoots.keys()) {
    if (isInside(root, abs) && (!best || root.length > best.length)) best = root;
  }
  if (!best) return;
  try {
    if (tree) assertProjectTreeWritable(best, abs); else assertProjectWritePath(best, abs);
  } catch (error) {
    activeRoots.get(best)?.refusals.push((error as Error).message);
    throw error;
  }
}

/** `fs` write verbs that refuse to follow links out of an active project root. */
export const projectFs = {
  writeFileSync(file: fs.PathLike, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions): void {
    guard(file);
    fs.writeFileSync(file, data, options);
  },
  appendFileSync(file: fs.PathLike, data: string | Uint8Array, options?: fs.WriteFileOptions): void {
    guard(file);
    fs.appendFileSync(file, data, options);
  },
  copyFileSync(src: fs.PathLike, dest: fs.PathLike, mode?: number): void {
    guard(dest);
    fs.copyFileSync(src, dest, mode);
  },
  mkdirSync(dir: fs.PathLike, options?: fs.MakeDirectoryOptions & { recursive?: boolean }): string | undefined {
    guard(dir);
    return fs.mkdirSync(dir, options);
  },
  chmodSync(file: fs.PathLike, mode: fs.Mode): void {
    guard(file);
    fs.chmodSync(file, mode);
  },
  cpSync(src: string, dest: string, options?: fs.CopySyncOptions): void {
    guard(dest, true);
    fs.cpSync(src, dest, options);
  },
};
