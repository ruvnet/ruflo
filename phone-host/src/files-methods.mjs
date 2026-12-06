// Read-only file listings for a full-access phone: the chat composer's @-file picker
// (files.searchPaths, falling back to files.list) and the Files tab (files.readDir). Shapes and
// ranking follow Orca (src/main/runtime/rpc/methods/files.ts, files/search/file-search.ts,
// files/search/mobile-path-search.ts, files/mobile-file-kind.ts; MIT, see NOTICE).
//
// Only names are returned, never contents. Everything is confined to the shared workspace's root:
// the inventory comes from `git ls-files` (tracked plus untracked-not-ignored, so node_modules and
// other ignored trees stay out), and a directory listing must resolve, after symlinks, inside the
// workspace's real path.
import { execFile } from 'node:child_process';
import { readdir, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { RpcError } from './rpc.mjs';

export const MOBILE_FILE_LIST_LIMIT = 5000;
const INVENTORY_LIMIT = 20_000;
const INVENTORY_BYTES = 8 * 1024 * 1024;
const INVENTORY_TTL_MS = 30_000;
const INVENTORY_ENTRIES = 8;
const MAX_QUERY = 256;
const MAX_DIR_ENTRIES = 5000;
const MAX_REL_PATH = 4096;
const SKIP_DIR_NAMES = new Set(['.git']);
const BINARY_EXT = new Set(['.avif', '.bmp', '.gif', '.heic', '.ico', '.jpeg', '.jpg', '.mov', '.mp3', '.mp4', '.pdf', '.png', '.webp', '.zip']);

/** A relative path with no root, drive, empty, `.` or `..` segment (Orca's isSafeMobileRelativePath). */
export function isSafeRelativePath(p) {
  if (typeof p !== 'string' || !p || p.length > MAX_REL_PATH || p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p) || p.includes('\0')) return false;
  return p.replace(/\\/g, '/').split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

const basenameOf = (p) => p.slice(p.lastIndexOf('/') + 1);
function fileKind(p) {
  const b = basenameOf(p); const dot = b.lastIndexOf('.');
  return dot > 0 && BINARY_EXT.has(b.slice(dot).toLowerCase()) ? 'binary' : 'text';
}
const fileRow = (relativePath) => ({ relativePath, basename: basenameOf(relativePath), kind: fileKind(relativePath) });

/** Full-path or basename prefix matches first, then substring matches (Orca's composer ranking). */
export function rankPaths(paths, query, limit) {
  const q = query.trim().toLowerCase();
  if (!q) return { paths: paths.slice(0, limit), totalCount: paths.length };
  const prefix = []; const substring = []; let totalCount = 0;
  for (const p of paths) {
    const lower = p.toLowerCase();
    if (lower.startsWith(q) || basenameOf(lower).startsWith(q)) { totalCount += 1; if (prefix.length < limit) prefix.push(p); } else if (lower.includes(q)) { totalCount += 1; if (substring.length < limit) substring.push(p); }
  }
  return { paths: [...prefix, ...substring].slice(0, limit), totalCount };
}

/** Workspace files git would show: tracked plus untracked-not-ignored, sorted, capped. */
export function gitListFiles(root) {
  return new Promise((resolve) => {
    // fsmonitor off: a repo's configured hook must not run because a phone typed '@'.
    execFile('git', ['-c', 'core.fsmonitor=false', '-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { timeout: 15_000, maxBuffer: INVENTORY_BYTES, encoding: 'utf8' }, (err, out) => {
        if (err && !out) { resolve({ paths: [], totalCount: 0, truncated: false }); return; }
        const all = [...new Set(String(out).split('\0'))].filter(isSafeRelativePath).sort((a, b) => a.localeCompare(b));
        resolve({ paths: all.slice(0, INVENTORY_LIMIT), totalCount: all.length, truncated: all.length > INVENTORY_LIMIT || Boolean(err) });
      });
  });
}

const withinRoot = (real, root) => real === root || real.startsWith(root + sep);

/**
 * @param {{ projects: { find: Function }, listFiles?: (root: string) => Promise<{ paths: string[], totalCount: number, truncated: boolean }>, now?: () => number }} deps
 */
export function createFilesMethods({ projects, listFiles = gitListFiles, now = Date.now }) {
  /** worktree path -> { expiresAt, promise } */
  const cache = new Map();

  async function worktreeOf(params) {
    const row = await projects.find(params?.worktree ?? params?.worktreeId);
    if (!row) throw new RpcError('worktree_not_found', 'That workspace is not shared with this phone');
    return row;
  }
  function inventory(root) {
    const hit = cache.get(root);
    if (hit && hit.expiresAt > now()) return hit.promise;
    const promise = listFiles(root);
    cache.set(root, { expiresAt: now() + INVENTORY_TTL_MS, promise });
    while (cache.size > INVENTORY_ENTRIES) cache.delete(cache.keys().next().value);
    return promise;
  }
  const reply = (row, files, totalCount, truncated) => ({ worktree: row.worktreeId, rootPath: row.path, files: files.map(fileRow), totalCount, truncated });

  return {
    'files.list': async (p) => {
      const row = await worktreeOf(p);
      const inv = await inventory(row.path);
      return reply(row, inv.paths.slice(0, MOBILE_FILE_LIST_LIMIT), inv.totalCount, inv.truncated || inv.paths.length > MOBILE_FILE_LIST_LIMIT);
    },

    'files.searchPaths': async (p) => {
      const row = await worktreeOf(p);
      const query = p?.query ?? '';
      if (typeof query !== 'string' || query.length > MAX_QUERY) throw new RpcError('invalid_argument', 'Invalid query');
      const limit = p?.limit ?? 16;
      if (!Number.isInteger(limit) || limit < 1 || limit > 32) throw new RpcError('invalid_argument', 'Invalid limit');
      // Orca's quick-open mode (the desktop's fuzzy search) is not served: an empty, versionless answer.
      if (p?.mode === 'quick-open') return { ...reply(row, [], 0, false), quickOpenSearchVersion: 0 };
      const inv = await inventory(row.path);
      const ranked = rankPaths(inv.paths, query, limit);
      return reply(row, ranked.paths, ranked.totalCount, inv.truncated || ranked.totalCount > limit);
    },

    'files.readDir': async (p) => {
      const row = await worktreeOf(p);
      const rel = p?.relativePath ?? '';
      if (typeof rel !== 'string' || (rel !== '' && !isSafeRelativePath(rel))) throw new RpcError('invalid_argument', 'Invalid path');
      let root; let dir;
      try { root = await realpath(row.path); dir = await realpath(rel ? join(root, rel) : root); } catch { throw new RpcError('not_found', 'No such directory'); }
      if (!withinRoot(dir, root)) throw new RpcError('forbidden', 'Outside the workspace');
      if (rel.split(/[\\/]/).some((part) => SKIP_DIR_NAMES.has(part))) throw new RpcError('forbidden', 'Not listed');
      let ents;
      try { ents = await readdir(dir, { withFileTypes: true }); } catch { throw new RpcError('not_found', 'No such directory'); }
      const out = [];
      for (const e of ents) {
        if (out.length >= MAX_DIR_ENTRIES) break;
        if (SKIP_DIR_NAMES.has(e.name)) continue;
        if (!e.isSymbolicLink()) { out.push({ name: e.name, isDirectory: e.isDirectory(), isSymlink: false }); continue; }
        // A link counts as a directory only when it lands inside the workspace; one that points out is a plain row.
        let isDirectory = false;
        try {
          const target = await realpath(join(dir, e.name));
          isDirectory = withinRoot(target, root) && (await stat(target)).isDirectory();
        } catch { /* dangling */ }
        out.push({ name: e.name, isDirectory, isSymlink: true });
      }
      return out.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
    },
  };
}

