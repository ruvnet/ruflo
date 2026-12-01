import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { computeBuildId, loadBundle } from '../src/bundle.mjs';
import { decodePairingOffer } from '../src/offer.mjs';
import { mintPairing } from '../src/pairing.mjs';
import { pickDefaultAddress, primaryRouteAddress } from '../src/network.mjs';
import { startPhoneHost } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { connectPhone } from './helpers/phone-client.mjs';

const BIND = '127.0.0.1';
const tmp = () => mkdtempSync(join(tmpdir(), 'ruflo-phone-test-'));

function makeBundle() {
  const dir = tmp();
  mkdirSync(join(dir, 'assets'));
  const files = { 'index.html': '<!doctype html><title>t</title>', 'assets/app.js': 'x'.repeat(200 * 1024) };
  const assets = Object.entries(files).map(([path, body]) => {
    writeFileSync(join(dir, path), body);
    return { path, sha256: createHash('sha256').update(body).digest('hex'), byteLength: Buffer.byteLength(body), contentType: path.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' };
  });
  const manifest = { schemaVersion: 1, buildId: computeBuildId(assets), desktopVersion: 'test', minCompatibleRuntimeProtocolVersion: 2, runtimeProtocolVersion: 3, pageVersion: 1, entrypoint: 'index.html', totalBytes: assets.reduce((n, a) => n + a.byteLength, 0), assets, routes: [] };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  return { dir, manifest };
}

describe('ruflo phone host', () => {
  let store; let host; let bundleFixture;
  const offerFor = (name) => decodePairingOffer(mintPairing({ store, endpoint: host.endpoint, name }).url);

  before(async () => {
    store = openStore({ dir: tmp() });
    bundleFixture = makeBundle();
    host = await startPhoneHost({ store, bind: BIND, port: 0, bundle: await loadBundle(bundleFixture.dir) });
  });
  after(() => host.close());

  it('mints a ruflo://pair offer with a canonical key and no stored token', () => {
    const p = mintPairing({ store, endpoint: host.endpoint, name: 'Offer check' });
    assert.match(p.url, /^ruflo:\/\/pair\?code=[A-Za-z0-9_-]+$/);
    const offer = decodePairingOffer(p.url);
    assert.deepEqual(Object.keys(offer).sort(), ['deviceToken', 'endpoint', 'pairedDeviceId', 'publicKeyB64', 'scope', 'v']);
    assert.equal(offer.v, 2); assert.equal(offer.scope, 'mobile'); assert.equal(offer.endpoint, host.endpoint);
    assert.equal(Buffer.from(offer.publicKeyB64, 'base64').length, 32);
    assert.deepEqual(decodePairingOffer(p.code), offer, 'the bare code pastes too');
    const stored = readFileSync(join(store.dir, 'devices.json'), 'utf8');
    assert.ok(!stored.includes(offer.deviceToken), 'device token must not be written to disk');
    for (const f of ['devices.json', 'host-key.json']) assert.equal(statSync(join(store.dir, f)).mode & 0o777, 0o600);
  });

  it('gives one credential to both apps: an orca:// and a ruflo:// QR link, one pasteable code', async () => {
    const { parseAppChoice } = await import('../src/pairing.mjs');
    const p = mintPairing({ store, endpoint: host.endpoint, name: 'Both apps', apps: parseAppChoice('both') });
    assert.deepEqual(p.links.map((l) => l.url.split(':')[0]), ['ruflo', 'orca']);
    const [r, o] = p.links.map((l) => decodePairingOffer(l.url));
    assert.deepEqual(r, o); assert.deepEqual(decodePairingOffer(p.code), r);
    assert.throws(() => parseAppChoice('other'), /--app/);
    const phone = await connectPhone(o);
    assert.equal((await phone.call('status.get')).ok, true);
    await phone.close();
  });

  it('authenticates with the real phone client and answers status.get and worktree.ps', async () => {
    const phone = await connectPhone(offerFor('Phone A'));
    const status = await phone.call('status.get');
    assert.equal(status.ok, true);
    assert.equal(status._meta.runtimeId, host.runtimeId);
    assert.equal(status.result.protocolVersion, 3);
    assert.equal(status.result.minCompatibleMobileVersion, 2);
    assert.deepEqual(status.result.capabilities, ['mobileWeb.bundle.v1']);
    const ps = await phone.call('worktree.ps', { limit: 50 });
    assert.deepEqual(ps.result, { worktrees: [], totalCount: 0, truncated: false });
    await phone.close();
  });

  it('refuses anything outside the read-only method list', async () => {
    const phone = await connectPhone(offerFor('Phone B'));
    for (const m of ['terminal.send', 'files.write', 'git.push', 'ruflo.remoteDevice.create', 'constructor', '__proto__']) {
      const r = await phone.call(m, { secret: 'never-logged' });
      assert.equal(r.ok, false); assert.equal(r.error.code, 'method_not_found', m);
    }
    const refused = new Map(host.refusedMethods());
    assert.equal(refused.get('terminal.send'), 1);
    assert.ok(!JSON.stringify(host.refusedMethods()).includes('never-logged'), 'only names are kept');
    await phone.close();
  });

  it('closes one socket, and keeps serving, when the device file is corrupt', async () => {
    const offer = offerFor('Phone H');
    const file = join(store.dir, 'devices.json');
    const good = readFileSync(file, 'utf8');
    writeFileSync(file, '{ not json', { mode: 0o600 });
    await assert.rejects(connectPhone(offer), (e) => e.closeCode === 1011 || e.message === 'closed');
    writeFileSync(file, good, { mode: 0o600 });
    const phone = await connectPhone(offerFor('Phone I'));
    assert.equal((await phone.call('status.get')).ok, true);
    await phone.close();
  });

  it('serves the web bundle: manifest, chunk and gzip range, and refuses unknown paths', async () => {
    const phone = await connectPhone(offerFor('Phone C'));
    const { result: m } = await phone.call('mobileWeb.bundle.manifest');
    assert.equal(m.manifest.buildId, bundleFixture.manifest.buildId);
    const chunk = await phone.call('mobileWeb.bundle.chunk', { buildId: m.manifest.buildId, path: 'index.html', offset: 0 });
    assert.equal(Buffer.from(chunk.result.dataBase64, 'base64').toString(), '<!doctype html><title>t</title>');
    assert.equal(chunk.result.eof, true);
    const range = await phone.call('mobileWeb.bundle.range', { buildId: m.manifest.buildId, path: 'assets/app.js', offset: 0 });
    assert.equal(range.result.encoding, 'gzip'); assert.equal(range.result.eof, true);
    for (const [params, code] of [
      [{ buildId: m.manifest.buildId, path: '../manifest.json', offset: 0 }, 'mobile_web_bundle_asset_unknown'],
      [{ buildId: 'f'.repeat(64), path: 'index.html', offset: 0 }, 'mobile_web_bundle_build_changed'],
      [{ buildId: m.manifest.buildId, path: 'assets/app.js', offset: 7 }, 'mobile_web_bundle_offset_invalid'],
    ]) {
      const r = await phone.call('mobileWeb.bundle.chunk', params);
      assert.equal(r.ok, false); assert.equal(r.error.message, code);
    }
    await phone.close();
  });

  it('refuses an unknown token and closes the socket', async () => {
    const offer = offerFor('Phone D');
    await assert.rejects(connectPhone(offer, { deviceToken: 'not-a-real-token' }), (e) => e.verdict?.kind === 'rejected' && e.verdict.errorCode === 'unauthorized');
  });

  it('refuses a legacy (v1) hello and any path other than /mobile', async () => {
    const offer = offerFor('Phone E');
    const ws = new WebSocket(offer.endpoint);
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'e2ee_hello', publicKeyB64: offer.publicKeyB64 }));
    assert.equal(await new Promise((r) => ws.once('close', r)), 4001);
    const other = new WebSocket(offer.endpoint.replace('/mobile', '/other'));
    const err = await new Promise((r) => other.once('unexpected-response', (_q, res) => r(res.statusCode)).once('error', () => r('error')));
    assert.ok(err === 404 || err === 'error');
  });

  it('drops an out-of-order frame instead of answering it', async () => {
    const phone = await connectPhone(offerFor('Phone F'));
    phone.seal({ id: 'skipped', method: 'status.get' }); // consumes counter 0 without sending
    const replies = [];
    phone.ws.on('message', (d) => replies.push(d));
    phone.ws.send(phone.seal({ id: 'late', method: 'status.get' }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(replies.length, 0);
    await phone.close();
  });

  it('cuts off a revoked device on its next request and refuses it afterwards', async () => {
    const offer = offerFor('Phone G');
    const phone = await connectPhone(offer);
    assert.equal((await phone.call('status.get')).ok, true);
    assert.equal(store.revoke(offer.pairedDeviceId), true);
    await assert.rejects(phone.call('status.get'), (e) => e.closeCode === 4004);
    await assert.rejects(connectPhone(offer), (e) => e.verdict?.errorCode === 'unauthorized');
  });

  it('refuses to listen on a public, wildcard or unassigned address', async () => {
    for (const bind of ['0.0.0.0', '8.8.8.8', '10.254.253.252', '::']) {
      await assert.rejects(startPhoneHost({ store, bind, port: 0 }), /refusing|not assigned/, bind);
    }
  });

  it('expires a pairing nobody used', () => {
    let t = 1_000;
    const s = openStore({ dir: tmp(), now: () => t });
    const { deviceToken } = s.mintDevice('Late phone');
    t += 11 * 60 * 1000;
    assert.equal(s.authenticate(deviceToken), null);
    assert.equal(s.list().length, 0);
  });

  it('refuses a bundle whose files do not match its manifest', async () => {
    const { dir } = makeBundle();
    writeFileSync(join(dir, 'index.html'), 'tampered');
    const b = await loadBundle(dir);
    await assert.rejects(b.chunk({ buildId: b.buildId, path: 'index.html', offset: 0 }), { message: 'mobile_web_bundle_asset_changed' });
  });
});

describe('project list', () => {
  it('lists shared repos and their worktrees, and answers an unchanged snapshot', async () => {
    const { execFileSync } = await import('node:child_process');
    const { realpathSync } = await import('node:fs');
    const { resolveProjects, createProjectCatalog } = await import('../src/projects.mjs');
    const repoDir = realpathSync(tmp());
    const g = (...a) => execFileSync('git', ['-C', repoDir, ...a], { stdio: 'pipe' });
    g('init', '-q', '-b', 'main'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const wtDir = join(realpathSync(tmp()), 'feature-wt');
    g('worktree', 'add', '-q', '-b', 'feature/x', wtDir);

    const { repos, skipped } = await resolveProjects([repoDir, join(repoDir, '.git', '..'), tmp()]);
    assert.equal(repos.length, 1, 'duplicates collapse'); assert.equal(skipped.length, 1, 'non-repo skipped');
    const s = openStore({ dir: tmp() });
    const h = await startPhoneHost({ store: s, bind: BIND, port: 0, projects: createProjectCatalog({ repos }) });
    try {
      const phone = await connectPhone(decodePairingOffer(mintPairing({ store: s, endpoint: h.endpoint, name: 'P' }).url));
      const rl = await phone.call('repo.list');
      assert.equal(rl.result.repos[0].path, repoDir);
      const ps = await phone.call('worktree.ps', { limit: 50, afterSnapshotId: null });
      assert.equal(ps.result.totalCount, 2);
      const [main, feat] = ps.result.worktrees;
      assert.equal(main.isMainWorktree, true); assert.equal(main.branch, 'main');
      assert.equal(feat.branch, 'feature/x'); assert.equal(feat.path, wtDir);
      assert.equal(feat.worktreeId, `${repos[0].id}::${wtDir}`);
      assert.deepEqual(ps.result.hostScope, { hostIds: ['local'], omittedHostIds: [] });
      const again = await phone.call('worktree.ps', { limit: 50, afterSnapshotId: ps.result.snapshotId });
      assert.deepEqual(again.result, { unchanged: true, snapshotId: ps.result.snapshotId });
      await phone.close();
    } finally { await h.close(); }
  });

  it('shares only the named workspace, and widening to the whole project wins', async () => {
    const { execFileSync } = await import('node:child_process');
    const { realpathSync } = await import('node:fs');
    const { resolveProjects, createProjectCatalog } = await import('../src/projects.mjs');
    const repoDir = realpathSync(tmp());
    const g = (...a) => execFileSync('git', ['-C', repoDir, ...a], { stdio: 'pipe' });
    g('init', '-q', '-b', 'main'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const a = join(realpathSync(tmp()), 'a'); const b = join(realpathSync(tmp()), 'b');
    g('worktree', 'add', '-q', '-b', 'a', a); g('worktree', 'add', '-q', '-b', 'b', b);

    const one = await resolveProjects({ workspaces: [join(b, '.')] });
    assert.equal(one.repos.length, 1); assert.equal(one.repos[0].path, repoDir, 'grouped under the main checkout');
    const rows = (await createProjectCatalog(one).worktreePs({})).worktrees;
    assert.deepEqual(rows.map((r) => r.branch), ['b']);
    assert.equal(rows[0].isMainWorktree, false);

    const two = await resolveProjects({ workspaces: [a, repoDir] });
    assert.deepEqual((await createProjectCatalog(two).worktreePs({})).worktrees.map((r) => r.branch), ['main', 'a']);

    const all = await resolveProjects({ projects: [repoDir], workspaces: [a] });
    assert.equal((await createProjectCatalog(all).worktreePs({})).totalCount, 3);
  });
});

describe('access levels', () => {
  it('answers full-access methods only for a full device on a full host', async () => {
    const s = openStore({ dir: tmp() });
    const calls = [];
    const h = await startPhoneHost({ store: s, bind: BIND, port: 0, fullMethods: { 'terminal.create': (p, conn) => { calls.push(conn.deviceId); return { ok: true }; } } });
    try {
      const reader = await connectPhone(decodePairingOffer(mintPairing({ store: s, endpoint: h.endpoint, name: 'R' }).url));
      const r = await reader.call('terminal.create', {});
      assert.equal(r.ok, false); assert.equal(r.error.code, 'method_not_found');
      const fullOffer = decodePairingOffer(mintPairing({ store: s, endpoint: h.endpoint, name: 'F', access: 'full' }).url);
      const full = await connectPhone(fullOffer);
      assert.equal((await full.call('terminal.create', {})).ok, true);
      assert.deepEqual(calls, [fullOffer.pairedDeviceId]);
      assert.equal(s.list().find((d) => d.deviceId === fullOffer.pairedDeviceId).access, 'full');
      await reader.close(); await full.close();
    } finally { await h.close(); }
  });

  it('never offers full-access methods on a host started without them', async () => {
    const s = openStore({ dir: tmp() });
    const h = await startPhoneHost({ store: s, bind: BIND, port: 0 });
    try {
      const full = await connectPhone(decodePairingOffer(mintPairing({ store: s, endpoint: h.endpoint, name: 'F', access: 'full' }).url));
      assert.equal((await full.call('terminal.create', {})).error.code, 'method_not_found');
      await full.close();
    } finally { await h.close(); }
  });
});

describe('teams and swarms', () => {
  it('shows a read-only phone the swarms, claims and Claude teams in shared workspaces only, without secrets', async () => {
    const { execFileSync } = await import('node:child_process');
    const { realpathSync } = await import('node:fs');
    const { resolveProjects, createProjectCatalog } = await import('../src/projects.mjs');
    const repoDir = realpathSync(tmp()); const elsewhere = realpathSync(tmp()); const home = realpathSync(tmp());
    execFileSync('git', ['-C', repoDir, 'init', '-q', '-b', 'main']);
    const write = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };
    const now = Date.now(); const iso = new Date(now).toISOString();
    write(join(repoDir, '.claude-flow', 'swarm', 'swarm-state.json'), { swarms: {
      s1: { swarmId: 'swarm-1', topology: 'hierarchical', status: 'running', maxAgents: 8, agents: [{}, {}], tasks: [{}], updatedAt: iso, config: { strategy: 'specialized' } },
      s2: { swarmId: 'swarm-old', status: 'terminated' } } });
    write(join(repoDir, '.claude-flow', 'hive-mind', 'state.json'), { initialized: true, topology: 'mesh', hiveToken: 'SECRET-HIVE-TOKEN', workers: [{}], updatedAt: iso });
    write(join(repoDir, '.claude-flow', 'claims', 'claims.json'), { claims: { c1: { issueId: 'pr-7', status: 'active', claimant: { agentId: 'coder-1' }, claimedAt: now, context: 'SECRET-CONTEXT' } } });
    const team = (name, cwd) => write(join(home, '.claude', 'teams', name, 'config.json'),
      { leadAgentId: 'lead', createdAt: now, members: [{ agentId: 'lead', name: 'team-lead', cwd, prompt: 'SECRET-PROMPT' }, { agentId: 'w', name: 'worker', cwd }] });
    team('shared-team', join(repoDir, 'src')); team('private-team', elsewhere);
    write(join(home, '.claude', 'teams', 'shared-team', 'inboxes', 'team-lead.json'),
      [{ from: 'worker', timestamp: iso, text: JSON.stringify({ type: 'idle_notification', summary: 'done with tests' }) }]);

    const { repos } = await resolveProjects([repoDir]);
    const savedHome = process.env.HOME; process.env.HOME = home;
    const s = openStore({ dir: tmp() });
    let h;
    try { h = await startPhoneHost({ store: s, bind: BIND, port: 0, projects: createProjectCatalog({ repos }) }); } finally { process.env.HOME = savedHome; }
    try {
      const phone = await connectPhone(decodePairingOffer(mintPairing({ store: s, endpoint: h.endpoint, name: 'Monitor' }).url));
      const r = await phone.call('ruflo.teamSnapshot.read', {});
      assert.equal(r.ok, true, JSON.stringify(r.error));
      assert.equal(r.result.workspaces.length, 1);
      const [ws] = r.result.workspaces;
      assert.match(ws.id, /^[0-9a-f]{16}$/, 'the key is a hash, not the path');
      assert.deepEqual(ws.claudeTeams.map((t) => t.name), ['shared-team']);
      assert.equal(ws.claudeTeams[0].members.find((m) => m.name === 'worker').status, 'idle');
      assert.deepEqual(ws.ruflo.swarms.map((x) => [x.id, x.agentCount, x.strategy]), [['swarm-1', 2, 'specialized']]);
      assert.equal(ws.ruflo.hive.workerCount, 1);
      assert.deepEqual(ws.ruflo.claims.map((c) => [c.issueId, c.claimant]), [['pr-7', 'coder-1']]);
      const sent = JSON.stringify(r.result);
      for (const secret of ['SECRET-HIVE-TOKEN', 'SECRET-CONTEXT', 'SECRET-PROMPT', elsewhere, home]) assert.ok(!sent.includes(secret), secret);
      await phone.close();
    } finally { await h.close(); }
  });
});

describe('default listen address', () => {
  const lan = (address, name = 'en0') => ({ name, address, kind: 'lan' });
  it('prefers a tailnet address', () => {
    assert.equal(pickDefaultAddress({ addresses: [lan('10.0.0.16'), { name: 'utun4', address: '100.80.1.2', kind: 'tailnet' }], primary: () => '10.0.0.17' }), '100.80.1.2');
  });
  it('picks the default route address over an alias listed first', () => {
    assert.equal(pickDefaultAddress({ addresses: [lan('10.0.0.16'), lan('10.0.0.17')], primary: () => '10.0.0.17' }), '10.0.0.17');
  });
  it('falls back to the first LAN address when the route is unknown or not one of ours', () => {
    const addresses = [lan('10.0.0.16'), lan('10.0.0.17')];
    assert.equal(pickDefaultAddress({ addresses, primary: () => null }), '10.0.0.16');
    assert.equal(pickDefaultAddress({ addresses, primary: () => '8.8.8.8' }), '10.0.0.16');
    assert.equal(pickDefaultAddress({ addresses: [], primary: () => null }), null);
  });
  it('reads the source address from the routing table', () => {
    assert.equal(primaryRouteAddress({ platform: 'linux', exec: () => '1.1.1.1 via 192.168.1.1 dev wlan0 src 192.168.1.89 uid 1000\n' }), '192.168.1.89');
    const mac = (cmd, args) => cmd === 'route' ? '   route to: default\ninterface: en0\n' : args[1] === 'en0' ? '10.0.0.17\n' : '';
    assert.equal(primaryRouteAddress({ platform: 'darwin', exec: mac }), '10.0.0.17');
    assert.equal(primaryRouteAddress({ platform: 'darwin', exec: (c) => c === 'route' ? 'interface: en0;rm\n' : 'x' }), null);
    assert.equal(primaryRouteAddress({ platform: 'win32', exec: () => 'x' }), null);
    assert.equal(primaryRouteAddress({ platform: 'linux', exec: () => '' }), null);
  });
});
