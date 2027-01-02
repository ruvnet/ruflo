import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { daemonStatus, listDevices, pairDevice, revokeDevice, startDaemon, stopDaemon } from '../src/daemon.mjs';
import { decodePairingOffer } from '../src/offer.mjs';
import { mintPairing } from '../src/pairing.mjs';
import { openStore } from '../src/store.mjs';
import { connectPhone } from './helpers/phone-client.mjs';

const run = promisify(execFile);
const BIN = new URL('../bin/ruflo-phone.mjs', import.meta.url).pathname;
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-phone-daemon-')));
const port = () => 20000 + Math.floor(Math.random() * 30000);

describe('background host (daemon) and agent-safe pairing', () => {
  let stateDir; let repo; let status;
  before(async () => {
    repo = tmp();
    execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'i']);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git']);
    stateDir = tmp();
    status = await startDaemon({ stateDir, bind: '127.0.0.1', port: port(), workspaces: [repo], full: true, cwd: repo });
  });
  after(async () => { await stopDaemon({ stateDir }); });

  it('starts once, reports itself, and refuses a second copy', async () => {
    assert.equal(status.running, true);
    assert.equal(status.full, true);
    assert.match(status.endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/mobile$/);
    assert.equal(statSync(join(stateDir, 'daemon.json')).mode & 0o777, 0o600);
    const again = await startDaemon({ stateDir, bind: '127.0.0.1', port: port(), workspaces: [repo] });
    assert.equal(again.alreadyRunning, true);
    assert.equal(again.pid, status.pid);
  });

  it('pairs without ever returning the code, link or QR text', async () => {
    const r = await pairDevice({ stateDir, name: 'Agent phone', access: 'full', show: 'file' });
    assert.deepEqual(Object.keys(r).sort(), ['access', 'deviceId', 'expiresAt', 'qrFile', 'shownIn']);
    assert.equal(r.shownIn, 'file');
    assert.doesNotMatch(JSON.stringify(r), /pair\?|code=|eyJ/);
    assert.equal(statSync(r.qrFile).mode & 0o777, 0o600);
    const page = readFileSync(r.qrFile, 'utf8');
    assert.match(page, /<svg[^>]+aria-label="Pairing QR code"/);
    assert.match(page, /FULL ACCESS/);
    const devices = await listDevices({ stateDir });
    assert.ok(devices.some((d) => d.deviceId === r.deviceId && d.access === 'full' && d.pending));
    assert.equal((await revokeDevice(r.deviceId, { stateDir })).revoked, true);
    assert.equal(existsSync(r.qrFile), false, 'revoking removes the page that holds the credential');
  });

  it('serves a phone paired against it, including the workspace reads', async () => {
    const store = openStore({ dir: stateDir });
    const phone = await connectPhone(decodePairingOffer(mintPairing({ store, endpoint: status.endpoint, name: 'P', access: 'full' }).url));
    const wt = (await phone.call('worktree.ps', {})).result.worktrees[0];
    assert.equal(wt.path, repo);
    const show = await phone.call('worktree.show', { worktree: `id:${wt.worktreeId}` });
    assert.equal(show.result.worktree.id, wt.worktreeId);
    assert.deepEqual((await phone.call('github.repoSlug', { repo: `id:${wt.repoId}` })).result, { owner: 'acme', repo: 'widgets' });
    assert.equal((await phone.call('worktree.activate', { worktree: `id:${wt.worktreeId}` })).result.activated, true);
    assert.equal((await phone.call('worktree.show', { worktree: 'id:repo_x::/etc' })).error.code, 'selector_not_found');
    const ev = phone.stream('runtime.clientEvents.subscribe', null);
    assert.equal((await ev.until((f) => f.result?.type === 'ready')).result.snapshot.sshStates.length, 0);
    const tab = await phone.call('session.tabs.createTerminal', { worktree: `id:${wt.worktreeId}` });
    assert.equal(tab.ok, true, 'a full-access phone gets terminals from the daemon');

    // Revoking the phone also closes the terminals it started.
    const watcher = await connectPhone(decodePairingOffer(mintPairing({ store, endpoint: status.endpoint, name: 'W', access: 'full' }).url));
    const count = async () => (await watcher.call('terminal.list', { worktree: `id:${wt.worktreeId}` })).result.terminals.length;
    assert.equal(await count(), 1);
    const victim = (await listDevices({ stateDir })).find((d) => d.name === 'P');
    await revokeDevice(victim.deviceId, { stateDir });
    const until = Date.now() + 6000;
    while (Date.now() < until && (await count()) > 0) await new Promise((r) => setTimeout(r, 200));
    assert.equal(await count(), 0, "a revoked phone's terminals are closed");
    await phone.close().catch(() => {}); await watcher.close();
  });

  it('the command line prints no code when it is not a terminal', async () => {
    const { stdout } = await run(process.execPath, [BIN, 'pair', '--state', stateDir, '--show', 'file', '--name', 'Scripted']);
    assert.match(stdout, /Wrote the pairing page to /);
    assert.doesNotMatch(stdout, /pair\?|eyJ/);
    const { stdout: js } = await run(process.execPath, [BIN, 'daemon', 'status', '--json', '--state', stateDir]);
    assert.equal(JSON.parse(js).full, true);
  });

  it('refuses a full-access pairing from a host started without --full', async () => {
    const other = tmp();
    await startDaemon({ stateDir: other, bind: '127.0.0.1', port: port(), workspaces: [repo], cwd: repo });
    try {
      await assert.rejects(pairDevice({ stateDir: other, access: 'full', show: 'file' }), { code: 'daemon_not_full' });
      const r = await pairDevice({ stateDir: other, access: 'read', show: 'file' });
      assert.equal(r.access, 'read');
    } finally { await stopDaemon({ stateDir: other }); }
    assert.equal((await daemonStatus({ stateDir: other })).running, false);
    await assert.rejects(pairDevice({ stateDir: other, show: 'file' }), { code: 'daemon_not_running' });
  });

  it('validates input at the boundary', async () => {
    await assert.rejects(pairDevice({ stateDir, access: 'root', show: 'file' }), { code: 'invalid_argument' });
    await assert.rejects(pairDevice({ stateDir, apps: ['evil'], show: 'file' }), { code: 'invalid_argument' });
    await assert.rejects(revokeDevice('../../etc', { stateDir }), { code: 'invalid_argument' });
    await assert.rejects(startDaemon({ stateDir: tmp(), port: 80 }), { code: 'invalid_argument' });
  });
});
