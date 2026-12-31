// Starts one phone host from command-line style options. Shared by `start` (foreground, with a
// prompt) and `daemon run` (background), so both serve exactly the same thing.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KNOWN_BUNDLE_DIRS, loadBundle } from './bundle.mjs';
import { CLOSE_REVOKED, createFullMethods } from './full-methods.mjs';
import { pickDefaultAddress } from './network.mjs';
import { createProjectCatalog, resolveProjects } from './projects.mjs';
import { startPhoneHost } from './server.mjs';
import { createTerminalManager, loadPty } from './terminals.mjs';

/** The bundle to serve: the one asked for (errors are fatal), else the first known one that loads. */
export async function findBundle(dir, warn = () => {}) {
  const chosen = dir ?? KNOWN_BUNDLE_DIRS.find((d) => existsSync(join(d, 'manifest.json')));
  if (!chosen) return null;
  try { return Object.assign(await loadBundle(chosen), { dir: chosen }); } catch (e) {
    if (dir) throw e;
    warn(`Ignoring the bundle at ${chosen}: ${e.message}`);
    return null;
  }
}

/**
 * @param {{ store: any, bind?: string, port?: number, bundleDir?: string, projects?: string[],
 *   workspaces?: string[], full?: boolean, cwd?: string, log?: (event: string, data?: object) => void,
 *   warn?: (msg: string) => void }} opts
 */
export async function runHost({ store, bind, port, bundleDir, projects = [], workspaces = [], full = false, cwd = process.cwd(), log = () => {}, warn = () => {} }) {
  const address = bind ?? pickDefaultAddress();
  if (!address) throw new Error('No LAN or Tailscale address found; pass --bind <ip> (see: ruflo-phone interfaces)');
  const bundle = await findBundle(bundleDir, warn);
  const shared = projects.length || workspaces.length ? { projects, workspaces } : { projects: [cwd] };
  const { repos, skipped, only } = await resolveProjects(shared);
  for (const d of skipped) warn(`Not a git repository, skipped: ${d}`);
  const catalog = createProjectCatalog({ repos, only });
  const terminals = full ? createTerminalManager({ pty: await loadPty(), log }) : null;
  const fullMethods = terminals ? createFullMethods({ terminals, projects: catalog, stateDir: store.dir }) : null;
  const host = await startPhoneHost({ store, bind: address, port, bundle, projects: catalog, fullMethods, log });

  // Method names (never params) a phone asked for and was refused: what the app needs next.
  let lastRefused = '';
  const saveRefused = () => {
    const now = JSON.stringify(host.refusedMethods());
    if (now === lastRefused) return;
    lastRefused = now;
    try { writeFileSync(join(store.dir, 'refused-methods.json'), now, { mode: 0o600 }); } catch { /* best effort */ }
  };
  // A revoked phone loses its terminals too, not just its connection.
  const reap = () => { const n = fullMethods ? fullMethods[CLOSE_REVOKED]((id) => store.isPaired(id)) : 0; if (n) log('revoked-terminals-closed', { count: n }); };
  const timer = setInterval(() => { saveRefused(); reap(); }, 2000);
  timer.unref();

  const sharedSummary = repos.map((r) => `${r.displayName} (${only.get(r.id) ? `${only.get(r.id).size} workspace${only.get(r.id).size === 1 ? '' : 's'}` : 'all workspaces'})`);
  return {
    host, terminals, bundle, repos, sharedSummary, endpoint: host.endpoint, full: Boolean(terminals),
    async close() {
      clearInterval(timer); saveRefused();
      const open = terminals ? terminals.list().length : 0;
      terminals?.closeAll();
      await host.close();
      return { closedTerminals: open };
    },
  };
}
