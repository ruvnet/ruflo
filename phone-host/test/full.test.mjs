import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { agentCommand } from '../src/agents.mjs';
import { createFullMethods } from '../src/full-methods.mjs';
import { decodePairingOffer } from '../src/offer.mjs';
import { mintPairing } from '../src/pairing.mjs';
import { createProjectCatalog, resolveProjects } from '../src/projects.mjs';
import { startPhoneHost } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { createTerminalManager, loadPty, terminalEnv } from '../src/terminals.mjs';
import { connectPhone } from './helpers/phone-client.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-phone-full-')));
const text = (st) => st.frames.filter((f) => f.result?.type === 'data').map((f) => f.result.chunk).join('');

describe('full access: tabs, terminals and agents', () => {
  let store; let host; let terminals; let repoDir; let worktreeId; let phone;
  const savedPath = process.env.PATH; const savedShell = process.env.SHELL;

  before(async () => {
    // A fake agent (`kimi`, not installed here) on PATH, so an agent tab runs something real and checkable.
    const bin = tmp();
    writeFileSync(join(bin, 'kimi'), '#!/bin/sh\necho "FAKE-KIMI in $(pwd)"\n');
    chmodSync(join(bin, 'kimi'), 0o755);
    process.env.PATH = `${bin}:${savedPath}`;
    process.env.SHELL = '/bin/sh';

    repoDir = tmp();
    const g = (...a) => execFileSync('git', ['-C', repoDir, ...a], { stdio: 'pipe' });
    g('init', '-q', '-b', 'main'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const shared = await resolveProjects({ projects: [repoDir] });
    const projects = createProjectCatalog(shared);
    worktreeId = (await projects.worktreePs({})).worktrees[0].worktreeId;

    store = openStore({ dir: tmp() });
    terminals = createTerminalManager({ pty: await loadPty() });
    host = await startPhoneHost({ store, bind: '127.0.0.1', port: 0, projects, fullMethods: createFullMethods({ terminals, projects }) });
    phone = await connectPhone(decodePairingOffer(mintPairing({ store, endpoint: host.endpoint, name: 'Full', access: 'full' }).url));
  });

  after(async () => {
    await phone?.close(); terminals?.closeAll(); await host?.close();
    process.env.PATH = savedPath; process.env.SHELL = savedShell;
  });

  it('tells a full-access phone that quick commands work, and a read-only phone nothing', async () => {
    // The Orca app hides its quick-commands sheet unless status.get lists this capability.
    const s = await phone.call('status.get');
    assert.ok(s.result.capabilities.includes('terminal.quick-commands.v1'));
    const reader = await connectPhone(decodePairingOffer(mintPairing({ store, endpoint: host.endpoint, name: 'Read caps' }).url));
    assert.deepEqual((await reader.call('status.get')).result.capabilities, []);
    await reader.close();
  });

  it('lists the installed agents for the new-tab menu', async () => {
    const r = await phone.call('preflight.detectAgents', { worktreeId });
    assert.ok(r.result.includes('kimi'));
    const s = await phone.call('settings.get');
    assert.equal(s.result.settings.defaultTuiAgent, r.result[0]);
    assert.deepEqual(s.result.settings.disabledTuiAgents, []);
  });

  it('opens a workspace, runs a shell, types into it and resizes it', async () => {
    const tabs = phone.stream('session.tabs.subscribe', { worktree: `id:${worktreeId}` });
    const first = await tabs.until((f) => f.result?.type === 'snapshot');
    assert.equal(first.streaming, true);
    await tabs.until((f) => f.result?.type === 'updated');
    assert.deepEqual(first.result.tabs, []);

    const created = await phone.call('session.tabs.createTerminal', { worktree: `id:${worktreeId}`, clientMutationId: 'm-1', activate: false, select: true });
    assert.equal(created.ok, true);
    const { id, terminal } = created.result.tab;
    const [parentTabId, leafId] = id.split('::');
    assert.ok(!parentTabId.includes(':')); assert.match(leafId, /^[0-9a-f-]{36}$/);
    const again = await phone.call('session.tabs.createTerminal', { worktree: `id:${worktreeId}`, clientMutationId: 'm-1' });
    assert.equal(again.result.tab.id, id, 'a retried create returns the same tab');

    const withTab = await tabs.until((f) => f.result?.type === 'updated' && f.result.tabs.length === 1);
    assert.equal(withTab.result.tabs[0].terminal, terminal);
    assert.equal(withTab.result.activeTabId, id);
    assert.ok(withTab.result.snapshotVersion > first.result.snapshotVersion);

    const term = phone.stream('terminal.subscribe', { terminal, client: { id: 'phone-1', type: 'mobile' }, viewport: { cols: 100, rows: 30 } });
    await term.until((f) => f.result?.type === 'subscribed');
    const sb = await term.until((f) => f.result?.type === 'scrollback');
    assert.deepEqual([sb.result.cols, sb.result.rows], [100, 30], 'scrollback echoes the phone viewport');

    const sent = await phone.call('terminal.send', { terminal, text: 'echo hello-$((40+2)); pwd', enter: true, client: { id: 'phone-1', type: 'mobile' } });
    assert.equal(sent.result.send.accepted, true);
    await term.until(() => text(term).includes('hello-42'));
    // pwd's line can arrive in a later chunk than echo's (seen on macOS), so wait for it too.
    await term.until(() => text(term).includes(repoDir)).catch(() => {});
    assert.ok(text(term).includes(repoDir), 'the shell starts in the workspace');

    const vp = await phone.call('terminal.updateViewport', { terminal, viewport: { cols: 60, rows: 20 } });
    assert.equal(vp.result.updated, true);
    await phone.call('terminal.send', { terminal, text: 'stty size', enter: true });
    await term.until(() => text(term).includes('20 60'));

    // A late cancel of an older stream must not stop the newer one on the same terminal and client.
    const client = { id: 'phone-1', type: 'mobile' };
    const fresh = phone.stream('terminal.subscribe', { terminal, client, viewport: { cols: 60, rows: 20 } });
    await fresh.until((f) => f.result?.type === 'subscribed');
    await phone.call('terminal.unsubscribe', { subscriptionId: terminal, client: { id: 'phone-1' }, requestId: term.id });
    await phone.call('terminal.send', { terminal, text: 'echo still-$((6*7))', enter: true });
    await fresh.until(() => text(fresh).includes('still-42'));
    // Without a requestId the slot is used, so this one ends the live stream.
    await phone.call('terminal.unsubscribe', { subscriptionId: terminal, client: { id: 'phone-1' } });
    await phone.call('terminal.send', { terminal, text: 'echo gone-$((6*8))', enter: true });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!text(fresh).includes('gone-48'), 'the slot cancel ended the stream');

    const list = await phone.call('terminal.list', { worktree: `id:${worktreeId}` });
    assert.ok(list.result.terminals.some((t) => t.handle === terminal));

    const closed = await phone.call('session.tabs.close', { worktree: `id:${worktreeId}`, tabId: id, reason: 'user' });
    assert.equal(closed.result.closed, true);
    await tabs.until((f) => f.result?.type === 'updated' && f.result.tabs.length === 0);
    assert.equal(terminals.get(terminal), null);
    const stale = await phone.call('terminal.send', { terminal, text: 'x' });
    assert.equal(stale.error.code, 'terminal_handle_stale');
  });

  it('opens an agent tab running that agent in the workspace', async () => {
    const created = await phone.call('session.tabs.createTerminal', { worktree: `id:${worktreeId}`, agent: 'kimi', clientMutationId: 'm-agent' });
    assert.equal(created.ok, true);
    const tabs = await phone.call('session.tabs.list', { worktree: `id:${worktreeId}` });
    const tab = tabs.result.tabs.find((t) => t.id === created.result.tab.id);
    assert.equal(tab.launchAgent, 'kimi');
    const term = phone.stream('terminal.subscribe', { terminal: created.result.tab.terminal, viewport: { cols: 80, rows: 24 } });
    await term.until(() => { if (process.env.DBG) writeFileSync(process.env.DBG, text(term)); return (text(term) + (term.frames.find((f) => f.result?.type === 'scrollback')?.result.serialized ?? '')).includes(`FAKE-KIMI in ${repoDir}`); });
  });

  it('starts Codex without its update screen, which a phone tab cannot get past', () => {
    assert.deepEqual(agentCommand('codex'), ['codex', '-c', 'check_for_update_on_startup=false']);
  });

  it("gives terminals none of the starting agent's session markers, and keeps the user's settings", () => {
    const env = terminalEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_MESSAGING_TOKEN: 't', CODEX_THREAD_ID: 'x', ANTHROPIC_MODEL: 'm', CLAUDE_CODE_USE_BEDROCK: '1' });
    assert.deepEqual(env, { PATH: '/bin', ANTHROPIC_MODEL: 'm', CLAUDE_CODE_USE_BEDROCK: '1' });
  });

  it('refuses an agent it does not know, and a workspace that is not shared', async () => {
    const bad = await phone.call('session.tabs.createTerminal', { worktree: `id:${worktreeId}`, agent: 'claude; rm -rf ~' });
    assert.equal(bad.error.code, 'agent_unknown');
    const other = await phone.call('session.tabs.createTerminal', { worktree: 'id:repo_x::/etc' });
    assert.equal(other.error.code, 'worktree_not_found');
  });

  it('gives a read-only phone none of it on the same host', async () => {
    const reader = await connectPhone(decodePairingOffer(mintPairing({ store, endpoint: host.endpoint, name: 'Read' }).url));
    for (const m of ['session.tabs.createTerminal', 'terminal.send', 'terminal.subscribe', 'preflight.detectAgents']) {
      assert.equal((await reader.call(m, { worktree: `id:${worktreeId}` })).error.code, 'method_not_found', m);
    }
    await reader.close();
  });
});
