// Read-only project listing for the phone's home screen: the git repositories this host was told to
// share (`--project <dir>`, default the current directory) and their worktrees, in the shapes the
// app reads from `repo.list` and `worktree.ps` (Orca src/shared/repo-types.ts and
// src/shared/runtime-worktree-contracts.ts, MIT, see NOTICE). Git runs with execFile, never a shell,
// and only `rev-parse` and `worktree list` are ever invoked.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const GIT_OPTS = { timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true };
const MAX_PROJECTS = 32;
const MAX_ROWS = 200;
const CACHE_MS = 3000;
const COLORS = ['#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#a855f7', '#14b8a6', '#ec4899', '#64748b'];

const idFor = (path) => `repo_${createHash('sha256').update(path).digest('hex').slice(0, 16)}`;

async function git(cwd, args) {
  const { stdout } = await run('git', ['-C', cwd, ...args], GIT_OPTS);
  return stdout;
}

/** Parses `git worktree list --porcelain`, skipping bare and prunable entries. */
export function parseWorktreePorcelain(text) {
  const rows = [];
  for (const block of text.split(/\n\n+/)) {
    const row = { path: null, branch: null, detached: false, skip: false };
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) row.path = line.slice(9);
      else if (line.startsWith('branch ')) row.branch = line.slice(7).replace(/^refs\/heads\//, '');
      else if (line === 'detached') row.detached = true;
      else if (line === 'bare' || line.startsWith('prunable')) row.skip = true;
    }
    if (row.path && !row.skip) rows.push(row);
  }
  return rows;
}

/**
 * Resolves what to share. `projects` are directories whose whole repository is shared, every worktree
 * included; `workspaces` are directories whose one checkout is shared, and nothing else of that
 * repository unless it is also listed. A directory outside any git repository is reported in
 * `skipped`, not thrown, so one bad path does not stop the host.
 * @param {string[] | { projects?: string[], workspaces?: string[] }} spec  an array means projects
 */
export async function resolveProjects(spec, { now = Date.now } = {}) {
  const { projects = [], workspaces = [] } = Array.isArray(spec) ? { projects: spec } : spec;
  const entries = [...projects.map((dir) => ({ dir, whole: true })), ...workspaces.map((dir) => ({ dir, whole: false }))];
  const repos = []; const skipped = [];
  /** @type {Map<string, { repo: object, only: Set<string> | null }>} */
  const byRoot = new Map();
  for (const { dir, whole } of entries.slice(0, MAX_PROJECTS)) {
    try {
      const top = realpathSync((await git(dir, ['rev-parse', '--show-toplevel'])).trim());
      // The main checkout owns the common .git directory; every linked worktree points back to it.
      const common = realpathSync((await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
      const root = basename(common) === '.git' ? dirname(common) : common;
      let entry = byRoot.get(root);
      if (!entry) {
        entry = {
          repo: { id: idFor(root), path: root, displayName: basename(root) || root, badgeColor: COLORS[repos.length % COLORS.length], addedAt: now(), kind: 'git' },
          only: new Set(),
        };
        byRoot.set(root, entry); repos.push(entry.repo);
      }
      if (whole) entry.only = null;
      else entry.only?.add(top);
    } catch { skipped.push(dir); }
  }
  /** Checkouts shared per repo id; null means all of them. */
  const only = new Map([...byRoot.values()].map((e) => [e.repo.id, e.only]));
  return { repos, skipped, only };
}

function rowFor(repo, wt, index) {
  const name = wt.branch ?? (wt.detached ? 'detached HEAD' : basename(wt.path));
  return {
    workspaceKind: 'git', worktreeId: `${repo.id}::${wt.path}`, repoId: repo.id, hostId: 'local',
    terminalPlatform: process.platform, repo: repo.displayName, path: wt.path, branch: wt.branch ?? '',
    isArchived: false, isMainWorktree: wt.path === repo.path, hasHostSidebarActivity: false,
    parentWorktreeId: null, childWorktreeIds: [], displayName: wt.path === repo.path ? repo.displayName : name,
    workspaceStatus: 'in-progress', sortOrder: index, linkedIssue: null, linkedPR: null,
    linkedLinearIssue: null, linkedGitLabMR: null, linkedGitLabIssue: null, comment: '',
    isPinned: false, isActive: false, unread: false, liveTerminalCount: 0, hasAttachedPty: false,
    unverifiableTerminalCount: 0, lastOutputAt: null, preview: '', status: 'inactive', agents: [],
    defaultBranch: false, ...(wt.detached ? { detachedHead: true } : {}),
  };
}

/** @param {{ repos: Array<{ id: string, path: string, displayName: string }>, only?: Map<string, Set<string> | null> }} projects */
export function createProjectCatalog({ repos, only = new Map() }) {
  let cached = null; let cachedAt = 0;

  async function rows() {
    if (cached && Date.now() - cachedAt < CACHE_MS) return cached;
    const out = [];
    for (const repo of repos) {
      let list;
      try { list = parseWorktreePorcelain(await git(repo.path, ['worktree', 'list', '--porcelain'])); } catch { list = [{ path: repo.path, branch: null, detached: false }]; }
      // Main checkout first, then the others by path, so the order is stable between polls.
      const allowed = only.get(repo.id);
      if (allowed) list = list.filter((wt) => allowed.has(wt.path));
      list.sort((a, b) => (a.path === repo.path ? -1 : b.path === repo.path ? 1 : a.path < b.path ? -1 : 1));
      for (const wt of list) out.push(rowFor(repo, wt, out.length));
      if (out.length >= MAX_ROWS) break;
    }
    cached = out.slice(0, MAX_ROWS); cachedAt = Date.now();
    return cached;
  }

  return {
    repoList: () => ({ repos }),
    /** The shared worktree row for an id (with or without the `id:` prefix), or null if not shared. */
    async find(selector) {
      if (typeof selector !== 'string') return null;
      const id = selector.startsWith('id:') ? selector.slice(3) : selector;
      return (await rows()).find((r) => r.worktreeId === id) ?? null;
    },
    async worktreePs(params) {
      const all = await rows();
      const limit = Number.isInteger(params?.limit) && params.limit > 0 ? params.limit : all.length;
      const result = {
        worktrees: all.slice(0, limit), totalCount: all.length, truncated: limit < all.length,
        hostScope: { hostIds: ['local'], omittedHostIds: [] },
      };
      if (params?.afterSnapshotId === undefined) return result;
      // Content-addressed like upstream's worktree-catalog-snapshot.ts: equal ids mean equal catalogs.
      const snapshotId = createHash('sha256').update(JSON.stringify(result)).digest('base64url').slice(0, 32);
      return params.afterSnapshotId === snapshotId ? { unchanged: true, snapshotId } : { ...result, snapshotId };
    },
  };
}
