// Read-only methods the phone's workspace screen calls on open. Shapes follow Orca's runtime
// (src/main/runtime/rpc/methods/{worktree,ui,client-events,runtime-client-capabilities,
// github-repo-work-item-methods}.ts and mobileRelay.projectSections; MIT, see NOTICE).
// None of them changes anything on this computer.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { RpcError, STREAMING } from './rpc.mjs';

const MAX_CAPABILITIES = 64;

/** owner/repo from a GitHub remote URL (https, ssh or scp form), else null. */
export function parseGithubSlug(url) {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(String(url ?? '').trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

function originUrl(path) {
  return new Promise((resolve) => {
    execFile('git', ['-C', path, 'remote', 'get-url', 'origin'], { timeout: 5000 }, (err, out) => resolve(err ? null : String(out).trim()));
  });
}

/** @param {{ projects: { find: Function, repoList: Function } }} deps */
export function createWorkspaceReads({ projects }) {
  async function worktreeOf(params) {
    const row = await projects.find(params?.worktree ?? params?.worktreeId);
    if (!row) throw new RpcError('selector_not_found', 'That workspace is not shared with this phone');
    return row;
  }
  async function repoOf(params) {
    const sel = String(params?.repo ?? params?.repoId ?? '');
    const id = sel.startsWith('id:') ? sel.slice(3) : sel;
    const repo = (await projects.repoList()).repos.find((r) => r.id === id || r.path === id);
    if (!repo) throw new RpcError('repo_not_found', 'That repository is not shared with this phone');
    return repo;
  }

  return {
    'worktree.show': async (p) => {
      const row = await worktreeOf(p);
      return { worktree: { ...row, id: row.worktreeId, linkedItems: [] } };
    },
    // The phone marks the workspace it opened. Nothing on this computer changes.
    'worktree.activate': async (p) => {
      const row = await worktreeOf(p);
      return { repoId: row.repoId, worktreeId: row.worktreeId, activated: true, sleepingAgentWake: 'not-applicable' };
    },
    'github.repoSlug': async (p) => parseGithubSlug(await originUrl((await repoOf(p)).path)),
    'ui.get': () => ({
      ui: { groupBy: 'repo', sortBy: 'recent', hideSleepingWorkspaces: false, hideDefaultBranchWorkspace: false, filterRepoIds: [], collapsedGroups: [], trustedOrcaHooks: {} },
    }),
    // Null: no desktop sidebar has published project sections, so the phone groups by repo.
    'mobileRelay.projectSections': () => ({ catalog: null }),
    'runtime.clientCapabilities.update': (p) => ({
      clientCapabilities: (Array.isArray(p?.clientCapabilities) ? p.clientCapabilities : []).filter((c) => typeof c === 'string').slice(0, MAX_CAPABILITIES),
    }),
    // The host has no client events to publish yet; the stream stays open (ready, then quiet) so the
    // phone's live-refresh hooks settle instead of retrying.
    'runtime.clientEvents.subscribe': (_p, conn) => {
      if (!conn) return { type: 'ready', subscriptionId: `ruflo-events-${randomUUID()}`, snapshot: { sshStates: [] } };
      conn.push({ type: 'ready', subscriptionId: `ruflo-events-${conn.requestId}`, snapshot: { sshStates: [] } });
      return STREAMING;
    },
    'runtime.clientEvents.unsubscribe': () => ({ unsubscribed: true }),
  };
}
