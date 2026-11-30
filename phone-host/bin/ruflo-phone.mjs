#!/usr/bin/env node
// ruflo-phone: pair the RuFlo phone app with this computer, without the ruPro desktop app.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import {
  KNOWN_BUNDLE_DIRS, assertInteractive, parseAppChoice, createProjectCatalog, resolveProjects, defaultStateDir, formatPairing, listPrivateAddresses,
  loadBundle, mintPairing, openStore, pickDefaultAddress, startPhoneHost,
} from '../src/index.mjs';
import { createFullMethods } from '../src/full-methods.mjs';
import { createTerminalManager, loadPty } from '../src/terminals.mjs';

const HELP = `ruflo-phone — connect the RuFlo phone app to this computer (LAN or Tailscale only)

Usage:
  ruflo-phone start [--project <dir>]... [--workspace <dir>]... [--bind <ip>] [--port <n>] [--bundle <dir>] [--name <phone>] [--app ruflo|orca|both] [--full]
      Start the host and show a QR code and pairing code for one phone.
      Then type: pair [--full] [--app ruflo|orca|both] [name] | devices | revoke <deviceId> | quit
  ruflo-phone interfaces        Private addresses you can bind
  ruflo-phone devices           Paired devices
  ruflo-phone revoke <deviceId> Unpair a device

Options:
  --full            Allow FULL ACCESS phones: terminals and agent tabs (Claude, Codex, Copilot...)
                    that run on this computer as you. The first pairing is full access; at the
                    prompt, 'pair --full' adds another. Phones paired without it stay read-only.
  --project <dir>   Share a whole repository: every worktree (repeatable)
  --workspace <dir> Share only this one checkout (repeatable)
                    With neither, the current directory's whole repository is shared.
  --app <which>     Which phone app the QR code is for: ruflo (default), orca, or both.
                    The pasteable code works in either app.
  --state <dir>   State directory (default ${defaultStateDir()})
  --port <n>      Port (default 8792)
  --bundle <dir>  Phone web bundle directory (host screens). Default: an installed one, if found.
`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    bind: { type: 'string' }, port: { type: 'string' }, bundle: { type: 'string' }, project: { type: 'string', multiple: true }, workspace: { type: 'string', multiple: true },
    name: { type: 'string' }, scheme: { type: 'string' }, app: { type: 'string' }, state: { type: 'string' },
    help: { type: 'boolean', short: 'h' }, full: { type: 'boolean' },
  },
});
const [cmd = 'help', ...rest] = positionals;

function printDevices(store) {
  const list = store.list();
  if (!list.length) return console.log('No paired devices.');
  for (const d of list) {
    const seen = d.lastSeenAt ? new Date(d.lastSeenAt).toISOString() : 'never';
    console.log(`${d.deviceId}  ${d.name}  ${d.access === 'full' ? 'FULL ACCESS' : 'read-only'}  ${d.pending ? 'waiting for scan' : `last seen ${seen}`}`);
  }
}

function printRefused(host) {
  const r = host.refusedMethods();
  if (r.length) console.log(`Methods the phone asked for that this host does not offer: ${r.map(([n, c]) => `${n} (${c})`).join(', ')}`);
}

async function findBundle() {
  const dir = opt.bundle ?? KNOWN_BUNDLE_DIRS.find((d) => existsSync(join(d, 'manifest.json')));
  if (!dir) return null;
  try { return await loadBundle(dir); } catch (e) {
    if (opt.bundle) throw e;
    console.error(`Ignoring the bundle at ${dir}: ${e.message}`);
    return null;
  }
}

async function start() {
  assertInteractive();
  const store = openStore({ dir: opt.state });
  const bind = opt.bind ?? pickDefaultAddress();
  if (!bind) throw new Error('No LAN or Tailscale address found; pass --bind <ip> (see: ruflo-phone interfaces)');
  // --scheme is the older spelling of --app.
  const defaultApps = parseAppChoice(opt.app ?? opt.scheme ?? 'ruflo');
  const bundle = await findBundle();
  const shared = opt.project || opt.workspace ? { projects: opt.project ?? [], workspaces: opt.workspace ?? [] } : { projects: [process.cwd()] };
  const { repos, skipped, only } = await resolveProjects(shared);
  for (const d of skipped) console.error(`Not a git repository, skipped: ${d}`);
  const projects = createProjectCatalog({ repos, only });
  // Full access: every terminal or agent a phone starts is announced here, on the computer.
  const say = (event, d = {}) => {
    if (event === 'connected') console.log(`\nPhone connected: ${d.name}`);
    else if (event === 'terminal-start') console.log(`\nA phone started ${d.launchAgent ? `an agent: ${d.launchAgent}` : 'a terminal'} (${d.handle})`);
    else if (event === 'terminal-exit') console.log(`\nTerminal ended (${d.handle})`);
    else console.log(`\nA connection was refused (${event}).`);
  };
  const terminals = opt.full ? createTerminalManager({ pty: await loadPty(), log: say }) : null;
  const host = await startPhoneHost({
    store, bind, port: opt.port ? Number(opt.port) : undefined, bundle, projects,
    fullMethods: terminals ? createFullMethods({ terminals, projects }) : null,
    log: say,
  });
  if (terminals) console.log('\nFULL ACCESS is on: a phone paired with full access can run terminals and agents on this computer, as you.');
  console.log(`Listening on ${host.endpoint}${bundle ? '' : '\nNo phone web bundle found: the app will connect but show "the host has no workspace bundle". Pass --bundle <dir>.'}`);

  console.log(repos.length ? `Shared with the phone: ${repos.map((r) => `${r.displayName} (${only.get(r.id) ? `${only.get(r.id).size} workspace${only.get(r.id).size === 1 ? '' : 's'}` : 'all workspaces'})`).join(', ')}` : 'No projects to show: run this inside a git repository, or pass --project <dir> or --workspace <dir>.');

  const pair = async (name, apps = defaultApps, access = 'read') => {
    if (access === 'full' && !terminals) throw new Error('start the host with --full to pair a full-access phone');
    const p = mintPairing({ store, endpoint: host.endpoint, name, apps, access });
    console.log(await formatPairing(p, name));
  };
  await pair(opt.name ?? 'Phone', defaultApps, terminals ? 'full' : 'read');

  // Method names (never params) the phone asked for and was refused, so the next feature can be
  // chosen from what the app actually needs. Names only, mode 0600, in the state directory.
  let lastRefused = '';
  const saveRefused = () => {
    const now = JSON.stringify(host.refusedMethods());
    if (now === lastRefused) return;
    lastRefused = now;
    try { writeFileSync(join(store.dir, 'refused-methods.json'), now, { mode: 0o600 }); } catch { /* best effort */ }
  };
  setInterval(saveRefused, 5000).unref();

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'ruflo-phone> ' });
  rl.prompt();
  for await (const line of rl) {
    const [c, ...args] = line.trim().split(/\s+/);
    try {
      if (c === 'pair') {
        let apps = defaultApps; let access = 'read';
        for (;;) {
          if (args[0] === '--app') { apps = parseAppChoice(args[1]); args.splice(0, 2); }
          else if (args[0] === '--full') { access = 'full'; args.shift(); }
          else if (args[0] === '--read') { access = 'read'; args.shift(); }
          else break;
        }
        await pair(args.join(' ') || 'Phone', apps, access);
      }
      else if (c === 'devices') { printDevices(store); printRefused(host); }
      else if (c === 'revoke' && args[0]) { console.log(store.revoke(args[0]) ? 'Revoked.' : 'No such device.'); host.disconnect(args[0]); }
      else if (c === 'quit' || c === 'exit') break;
      else if (c) console.log('Commands: pair [--full] [--app ruflo|orca|both] [name] | devices | revoke <deviceId> | quit');
    } catch (e) { console.error(e.message); }
    rl.prompt();
  }
  rl.close();
  printRefused(host);
  if (terminals) { const n = terminals.list().length; terminals.closeAll(); if (n) console.log(`Closed ${n} terminal${n === 1 ? '' : 's'} the phone had open.`); }
  await host.close();
}

try {
  if (opt.help || cmd === 'help') console.log(HELP);
  else if (cmd === 'interfaces') for (const a of listPrivateAddresses()) console.log(`${a.address}\t${a.kind}\t${a.name}`);
  else if (cmd === 'devices') printDevices(openStore({ dir: opt.state }));
  else if (cmd === 'revoke') {
    if (!rest[0]) throw new Error('usage: ruflo-phone revoke <deviceId>');
    console.log(openStore({ dir: opt.state }).revoke(rest[0]) ? 'Revoked. A running host drops it on its next request.' : 'No such device.');
  } else if (cmd === 'start') await start();
  else { console.error(HELP); process.exitCode = 1; }
} catch (e) {
  console.error(`ruflo-phone: ${e.message}`);
  process.exitCode = 1;
}
