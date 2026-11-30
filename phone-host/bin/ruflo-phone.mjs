#!/usr/bin/env node
// ruflo-phone: pair the RuFlo or Orca phone app with this computer, without the ruPro desktop app.
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import {
  assertInteractive, parseAppChoice, defaultStateDir, formatPairing, listPrivateAddresses, mintPairing, openStore,
} from '../src/index.mjs';
import { runHost } from '../src/host-runtime.mjs';
import {
  clearDaemonState, daemonStatus, listDevices, pairDevice, revokeDevice, startDaemon, stopDaemon, writeDaemonState,
} from '../src/daemon.mjs';
import { sweepPairingPages } from '../src/qr-page.mjs';
import { PAIRING_TTL_MS } from '../src/store.mjs';

// How a person runs this: `ruflo phone` when started by the ruflo CLI, else this bin's own name.
const CMD = process.env.RUFLO_PHONE_CMD === 'ruflo phone' ? 'ruflo phone' : 'ruflo-phone';

const HELP = `ruflo-phone — connect the RuFlo or Orca phone app to this computer (LAN or Tailscale only)

Background host (recommended):
  ${CMD} daemon start [host options]   Start the host in the background
  ${CMD} daemon status [--json]        Is it running, where, with which options
  ${CMD} daemon stop                   Stop it (closes any terminals phones opened)
  ${CMD} pair [--full] [--app ruflo|orca|both] [--name <phone>] [--show terminal|window|file]
      Pair a phone with the running host. In a terminal the QR code is printed there; otherwise
      (--show window) it opens as a local page in your browser, and nothing is printed.

Foreground host:
  ${CMD} start [host options] [--name <phone>]
      Start the host here, print a QR code, then take commands at the prompt:
      pair [--full] [--app ruflo|orca|both] [name] | devices | revoke <deviceId> | quit

Devices:
  ${CMD} devices [--json]      Paired devices and their access
  ${CMD} revoke <deviceId>     Unpair a device; it is disconnected at once
  ${CMD} interfaces            Private addresses you can bind

Host options:
  --full            Allow FULL ACCESS phones: terminals and agent tabs (Claude, Codex, Copilot...)
                    that run on this computer as you. Only phones paired with --full get them.
  --project <dir>   Share a whole repository: every worktree (repeatable)
  --workspace <dir> Share only this one checkout (repeatable)
                    With neither, the current directory's whole repository is shared.
  --bind <ip>       Private address to listen on (default: Tailscale, else LAN)
  --port <n>        Port (default 8792)
  --bundle <dir>    Phone web bundle (host screens). Default: the one shipped with this package.
  --app <which>     Which app the QR code is for: ruflo, orca or both (default both).
                    The pasteable code works in either app.
  --state <dir>     State directory (default ${defaultStateDir()})
`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    bind: { type: 'string' }, port: { type: 'string' }, bundle: { type: 'string' }, project: { type: 'string', multiple: true }, workspace: { type: 'string', multiple: true },
    name: { type: 'string' }, scheme: { type: 'string' }, app: { type: 'string' }, state: { type: 'string' }, show: { type: 'string' },
    help: { type: 'boolean', short: 'h' }, full: { type: 'boolean' }, json: { type: 'boolean' },
  },
});
const [cmd = 'help', ...rest] = positionals;
const stateDir = opt.state ?? defaultStateDir();
const hostOpts = () => ({
  full: Boolean(opt.full), bind: opt.bind, port: opt.port ? Number(opt.port) : undefined,
  projects: opt.project ?? [], workspaces: opt.workspace ?? [], bundle: opt.bundle,
});

const stamp = () => new Date().toISOString();
function eventLine(event, d = {}) {
  if (event === 'connected') return `Phone connected: ${d.name}`;
  if (event === 'terminal-start') return `A phone started ${d.launchAgent ? `an agent: ${d.launchAgent}` : 'a terminal'} (${d.handle})`;
  if (event === 'terminal-exit') return `Terminal ended (${d.handle})`;
  if (event === 'revoked-terminals-closed') return `Closed ${d.count} terminal(s) of a revoked phone`;
  return `A connection was refused (${event}).`;
}

async function printDevices() {
  const list = await listDevices({ stateDir });
  if (opt.json) return console.log(JSON.stringify(list, null, 2));
  if (!list.length) return console.log('No paired devices.');
  for (const d of list) console.log(`${d.deviceId}  ${d.name}  ${d.access === 'full' ? 'FULL ACCESS' : 'read-only'}  ${d.pending ? 'waiting for scan' : `last seen ${d.lastSeenAt ?? 'never'}`}`);
}

function describe(rt) {
  const lines = [`Listening on ${rt.endpoint}`];
  if (rt.full) lines.push('FULL ACCESS is on: a phone paired with full access can run terminals and agents on this computer, as you.');
  if (!rt.bundle) lines.push('No phone web bundle found: the app will connect but show "the host has no workspace bundle". Pass --bundle <dir>.');
  lines.push(rt.sharedSummary.length ? `Shared with the phone: ${rt.sharedSummary.join(', ')}` : 'No projects to show: run this inside a git repository, or pass --project <dir> or --workspace <dir>.');
  return lines.join('\n');
}

/** Foreground host with a prompt. */
async function start() {
  assertInteractive();
  const store = openStore({ dir: stateDir });
  const defaultApps = parseAppChoice(opt.app ?? opt.scheme ?? 'both');
  const rt = await runHost({ store, ...hostOpts(), bundleDir: opt.bundle, log: (e, d) => console.log(`\n${eventLine(e, d)}`), warn: (m) => console.error(m) });
  console.log(`\n${describe(rt)}`);
  const pair = async (name, apps = defaultApps, access = 'read') => {
    if (access === 'full' && !rt.full) throw new Error('start the host with --full to pair a full-access phone');
    console.log(await formatPairing(mintPairing({ store, endpoint: rt.endpoint, name, apps, access }), name));
  };
  await pair(opt.name ?? 'Phone', defaultApps, rt.full ? 'full' : 'read');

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
      } else if (c === 'devices') {
        await printDevices();
        const r = rt.host.refusedMethods();
        if (r.length) console.log(`Methods the phone asked for that this host does not offer: ${r.map(([n, k]) => `${n} (${k})`).join(', ')}`);
      } else if (c === 'revoke' && args[0]) { console.log((await revokeDevice(args[0], { stateDir })).revoked ? 'Revoked.' : 'No such device.'); rt.host.disconnect(args[0]); }
      else if (c === 'quit' || c === 'exit') break;
      else if (c) console.log('Commands: pair [--full] [--app ruflo|orca|both] [name] | devices | revoke <deviceId> | quit');
    } catch (e) { console.error(e.message); }
    rl.prompt();
  }
  rl.close();
  const { closedTerminals } = await rt.close();
  if (closedTerminals) console.log(`Closed ${closedTerminals} terminal${closedTerminals === 1 ? '' : 's'} the phone had open.`);
}

/** `daemon run`: the background process itself. Output goes to daemon.log; it never mints a code. */
async function runDaemon() {
  const log = (m) => console.log(`${stamp()} ${m}`);
  process.on('uncaughtException', (e) => { log(`uncaught exception: ${e?.stack ?? e}`); });
  process.on('unhandledRejection', (e) => { log(`unhandled rejection: ${e?.stack ?? e}`); });
  const store = openStore({ dir: stateDir });
  const rt = await runHost({ store, ...hostOpts(), bundleDir: opt.bundle, log: (e, d) => log(eventLine(e, d)), warn: log });
  writeDaemonState(stateDir, {
    pid: process.pid, endpoint: rt.endpoint, full: rt.full, bundle: rt.bundle?.dir ?? null,
    startedAt: stamp(), shared: rt.sharedSummary,
  });
  log(describe(rt).replace(/\n/g, `\n${stamp()} `));
  // Pairing pages hold a credential until the pairing expires; remove them after that.
  const sweep = setInterval(() => sweepPairingPages(stateDir, PAIRING_TTL_MS), 60_000);
  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return; stopping = true;
    clearInterval(sweep);
    const { closedTerminals } = await rt.close().catch(() => ({ closedTerminals: 0 }));
    clearDaemonState(stateDir, process.pid);
    sweepPairingPages(stateDir, 0);
    log(`stopped (${sig}); closed ${closedTerminals} terminal(s)`);
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

async function daemon(sub) {
  if (sub === 'run') return runDaemon();
  if (sub === 'start') {
    const s = await startDaemon({ stateDir, ...hostOpts() });
    if (opt.json) return console.log(JSON.stringify(s, null, 2));
    console.log(s.alreadyRunning ? `Already running (pid ${s.pid}) on ${s.endpoint}${s.full ? ', FULL ACCESS allowed' : ''}.` : `Started (pid ${s.pid}) on ${s.endpoint}${s.full ? ', FULL ACCESS allowed' : ''}.`);
    if (s.alreadyRunning && (opt.full ?? false) !== s.full) console.log(`It is running with different options: '${CMD} daemon stop' first to change them.`);
    console.log(`Shared: ${(s.shared ?? []).join(', ') || 'nothing'}\nLog: ${s.logFile}\nNext: ${CMD} pair${s.full ? ' [--full]' : ''}`);
    return;
  }
  if (sub === 'stop') return console.log((await stopDaemon({ stateDir })).stopped ? 'Stopped.' : 'It was not running.');
  if (sub === 'status' || sub === undefined) {
    const s = await daemonStatus({ stateDir });
    if (opt.json) return console.log(JSON.stringify(s, null, 2));
    if (!s.running) return console.log(`Not running. Start it with: ${CMD} daemon start [--full]\nLog: ${s.logFile}`);
    return console.log(`Running (pid ${s.pid}) on ${s.endpoint} since ${s.startedAt}\nAccess: ${s.full ? 'FULL ACCESS allowed (pair --full)' : 'read-only phones only'}\nShared: ${(s.shared ?? []).join(', ') || 'nothing'}\nBundle: ${s.bundle ?? 'none'}\nLog: ${s.logFile}`);
  }
  throw new Error(`usage: ${CMD} daemon start|stop|status`);
}

async function pair() {
  const access = opt.full ? 'full' : 'read';
  const apps = parseAppChoice(opt.app ?? opt.scheme ?? 'both');
  const name = opt.name ?? rest.join(' ') ?? 'Phone';
  const tty = process.stdin.isTTY && process.stdout.isTTY;
  const show = opt.show ?? (tty ? 'terminal' : 'window');
  if (show === 'terminal') {
    assertInteractive();
    const s = await daemonStatus({ stateDir });
    if (!s.running) throw new Error(`The phone host is not running: start it with '${CMD} daemon start'`);
    if (access === 'full' && !s.full) throw new Error(`The phone host was started without --full. Restart it: ${CMD} daemon stop && ${CMD} daemon start --full`);
    const p = mintPairing({ store: openStore({ dir: stateDir }), endpoint: s.endpoint, name: name || 'Phone', apps, access });
    return console.log(await formatPairing(p, name || 'Phone'));
  }
  const r = await pairDevice({ stateDir, name: name || 'Phone', access, apps, show });
  console.log(r.shownIn === 'window' ? `Opened the pairing page in your browser (${r.access === 'full' ? 'FULL ACCESS' : 'read-only'}, device ${r.deviceId}, expires ${r.expiresAt}).` : `Wrote the pairing page to ${r.qrFile}; open it on this computer (device ${r.deviceId}, expires ${r.expiresAt}).`);
}

try {
  if (opt.help || cmd === 'help') console.log(HELP);
  else if (cmd === 'interfaces') for (const a of listPrivateAddresses()) console.log(`${a.address}\t${a.kind}\t${a.name}`);
  else if (cmd === 'devices') await printDevices();
  else if (cmd === 'revoke') {
    if (!rest[0]) throw new Error(`usage: ${CMD} revoke <deviceId>`);
    console.log((await revokeDevice(rest[0], { stateDir })).revoked ? 'Revoked. The host disconnects it within 2 seconds.' : 'No such device.');
  } else if (cmd === 'start') await start();
  else if (cmd === 'daemon') await daemon(rest[0]);
  else if (cmd === 'pair') await pair();
  else { console.error(HELP); process.exitCode = 1; }
} catch (e) {
  console.error(`ruflo-phone: ${e.message}`);
  process.exitCode = 1;
}

