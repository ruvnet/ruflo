// The chat view end to end, over the real E2EE phone client: agent tabs started by the host gain
// `agentStatus.providerSession`, and nativeChat.* serves their transcripts. `claude` and `codex`
// are fake agents on PATH that write fixture transcripts where the real ones would.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { claudeFolderTrusted, createChatSessions } from '../src/chat-sessions.mjs';
import { createFullMethods } from '../src/full-methods.mjs';
import { decodePairingOffer } from '../src/offer.mjs';
import { mintPairing } from '../src/pairing.mjs';
import { createProjectCatalog, resolveProjects } from '../src/projects.mjs';
import { startPhoneHost } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { createTerminalManager, loadPty } from '../src/terminals.mjs';
import { connectPhone } from './helpers/phone-client.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-phone-chat-host-')));
const fixtureDir = fileURLToPath(new URL('./fixtures/', import.meta.url));

// Writes the first 7 Claude records at once and the rest a moment later, as a live session would.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const id = process.argv[process.argv.indexOf('--session-id') + 1];
const dir = path.join(process.env.FAKE_CLAUDE_ROOT, process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
if (process.env.FAKE_CLAUDE_QUIET) { console.log('FAKE-CLAUDE waiting at its trust prompt'); setTimeout(() => {}, 60000); return; }
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, id + '.jsonl');
const lines = fs.readFileSync(path.join(process.env.FAKE_FIXTURES, 'claude-transcript.jsonl'), 'utf8').replaceAll('SESSION', id).split('\\n');
console.log('FAKE-CLAUDE ' + id);
fs.writeFileSync(file, lines.slice(0, 7).join('\\n') + '\\n');
setTimeout(() => fs.appendFileSync(file, lines.slice(7).join('\\n')), 700);
setTimeout(() => {}, 60000);
`;

// Codex names its own session and creates the rollout only after a while (its first prompt).
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path'); const { randomUUID } = require('crypto');
const id = randomUUID(); const now = new Date(); const p = (n) => String(n).padStart(2, '0');
const dir = path.join(process.env.FAKE_CODEX_ROOT, String(now.getFullYear()), p(now.getMonth() + 1), p(now.getDate()));
const stamp = now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate()) + 'T' + p(now.getHours()) + '-' + p(now.getMinutes()) + '-' + p(now.getSeconds());
console.log('FAKE-CODEX');
setTimeout(() => {
  fs.mkdirSync(dir, { recursive: true });
  const text = fs.readFileSync(path.join(process.env.FAKE_FIXTURES, 'codex-rollout.jsonl'), 'utf8')
    .replaceAll('SESSION', id).replace('"STARTED"', JSON.stringify(now.toISOString())).replace('"CWD"', JSON.stringify(process.cwd()));
  fs.writeFileSync(path.join(dir, 'rollout-' + stamp + '-' + id + '.jsonl'), text);
}, 400);
setTimeout(() => {}, 60000);
`;

describe('chat view over the phone connection', () => {
  let store; let host; let terminals; let worktreeId; let repoDir; let phone; let readOnly; let claudeRoot; let codexRoot; let tabs;
  const saved = { PATH: process.env.PATH, SHELL: process.env.SHELL, HOME: process.env.HOME };
  const wt = () => ({ worktree: `id:${worktreeId}` });

  before(async () => {
    const bin = tmp();
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE); chmodSync(join(bin, 'claude'), 0o755);
    writeFileSync(join(bin, 'codex'), FAKE_CODEX); chmodSync(join(bin, 'codex'), 0o755);
    claudeRoot = tmp(); codexRoot = tmp();
    // A fresh HOME: the login shell must not read the user's ~/.profile, which could put the real
    // `claude` ahead of the fake one on PATH.
    Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, SHELL: '/bin/sh', HOME: tmp(), FAKE_CLAUDE_ROOT: claudeRoot, FAKE_CODEX_ROOT: codexRoot, FAKE_FIXTURES: fixtureDir });

    repoDir = tmp();
    const g = (...a) => execFileSync('git', ['-C', repoDir, ...a], { stdio: 'pipe' });
    g('init', '-q', '-b', 'main'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const projects = createProjectCatalog(await resolveProjects({ projects: [repoDir] }));
    worktreeId = (await projects.worktreePs({})).worktrees[0].worktreeId;

    store = openStore({ dir: tmp() });
    terminals = createTerminalManager({ pty: await loadPty() });
    const chatSessions = createChatSessions({ roots: { claude: [claudeRoot], codex: [codexRoot] }, pollMs: 100, maxPollMs: 200 });
    const fullMethods = createFullMethods({ terminals, projects, chatSessions, chatPollMs: 100, trustPollMs: 100 });
    host = await startPhoneHost({ store, bind: '127.0.0.1', port: 0, projects, fullMethods });
    phone = await connectPhone(decodePairingOffer(mintPairing({ store, endpoint: host.endpoint, name: 'Full', access: 'full' }).url));
    readOnly = await connectPhone(decodePairingOffer(mintPairing({ store, endpoint: host.endpoint, name: 'RO' }).url));
    tabs = phone.stream('session.tabs.subscribe', wt());
    await tabs.until((f) => f.result?.type === 'snapshot');
  });

  after(async () => {
    await phone?.close(); await readOnly?.close(); terminals?.closeAll(); await host?.close();
    Object.assign(process.env, saved);
    for (const k of ['FAKE_CLAUDE_ROOT', 'FAKE_CODEX_ROOT', 'FAKE_FIXTURES']) delete process.env[k];
  });

  const tabRow = async (id, pred) => (await tabs.until((f) => f.result?.type === 'updated'
    && f.result.tabs.some((t) => t.id === id && pred(t)), 15000)).result.tabs.find((t) => t.id === id);

  it('a Claude tab reports its session once Claude is past its trust prompt, and its transcript streams to the chat view', async () => {
    const created = await phone.call('session.tabs.createTerminal', { ...wt(), agent: 'claude' });
    // This folder is not trusted (a fresh HOME), so the session shows once Claude writes its transcript.
    const row = await tabRow(created.result.tab.id, (t) => t.agentStatus?.providerSession);
    const { agentStatus } = row;
    assert.equal(row.launchAgent, 'claude');
    assert.equal(agentStatus.agentType, 'claude');
    assert.equal(agentStatus.providerSession.key, 'session_id');
    assert.match(agentStatus.providerSession.id, /^[0-9a-f-]{36}$/);
    assert.ok(agentStatus.providerSession.transcriptPath.startsWith(`${claudeRoot}/`));
    assert.equal(agentStatus.paneKey, `${row.parentTabId}:${row.leafId}`);
    assert.equal(agentStatus.terminalHandle, row.terminal);
    const sessionId = agentStatus.providerSession.id;

    // The phone may send any transcriptPath; the host reads only its own record of the session.
    const chat = phone.stream('nativeChat.subscribe', {
      agent: 'claude', sessionId, limit: 40, subscriptionId: `claude:${sessionId}:x1`,
      capabilities: { transcriptPending: 1 }, transcriptPath: '/etc/passwd',
    });
    const snap = await chat.until((f) => f.result?.type === 'snapshot' && f.result.messages?.length > 0, 15000);
    assert.equal(snap.streaming, true);
    assert.deepEqual(snap.result.messages.map((m) => m.id), ['u-1', 'a-1', 'a-2', 'u-2', 'a-3']);
    assert.equal(snap.result.hasMore, false);
    assert.equal(typeof snap.result.beforeOffset, 'number');
    assert.equal(snap.result.lifecycle.state, 'completed');
    const appended = await chat.until((f) => f.result?.type === 'appended' && f.result.messages.some((m) => m.id === 'u-5'), 15000);
    assert.equal(appended.result.messages.at(-1).role, 'system');

    const page = await phone.call('nativeChat.readSession', { agent: 'claude', sessionId, limit: 2 });
    assert.deepEqual(page.result.messages.map((m) => m.id), ['u-4', 'u-5']);
    assert.equal(page.result.hasMore, true);
    const older = await phone.call('nativeChat.readSession', { agent: 'claude', sessionId, limit: 2, beforeOffset: page.result.beforeOffset });
    assert.deepEqual(older.result.messages.map((m) => m.id), ['u-2', 'a-3']);

    const un = await phone.call('nativeChat.unsubscribe', { subscriptionId: `claude:${sessionId}:x1` });
    assert.equal(un.result.unsubscribed, true);
    const end = await chat.until((f) => f.result?.type === 'end');
    assert.equal(end.streaming, undefined);
  });

  it('holds a Claude tab\'s session back while Claude waits at its trust prompt, and shows it once the folder is trusted', async () => {
    process.env.FAKE_CLAUDE_QUIET = '1';
    let created;
    try { created = await phone.call('session.tabs.createTerminal', { ...wt(), agent: 'claude' }); } finally { delete process.env.FAKE_CLAUDE_QUIET; }
    const id = created.result.tab.id;
    const waiting = await tabRow(id, (t) => t.agentStatus);
    await new Promise((r) => setTimeout(r, 2000));
    const still = (await phone.call('session.tabs.list', wt())).result?.tabs?.find((t) => t.id === id) ?? waiting;
    assert.equal(still.agentStatus.agentType, 'claude');
    assert.equal(still.agentStatus.providerSession, undefined, 'no session while the trust prompt is up');
    writeFileSync(join(process.env.HOME, '.claude.json'), JSON.stringify({ projects: { [repoDir]: { hasTrustDialogAccepted: true } } }));
    const shown = await tabRow(id, (t) => t.agentStatus?.providerSession);
    assert.match(shown.agentStatus.providerSession.id, /^[0-9a-f-]{36}$/);
    await phone.call('session.tabs.close', { ...wt(), tabId: id, reason: 'user' });
  });

  it('counts only a trust Claude recorded for that exact folder', async () => {
    const home = tmp(); const env = { CLAUDE_CONFIG_DIR: home };
    const parent = tmp(); const child = join(parent, 'child'); mkdirSync(child);
    assert.equal(await claudeFolderTrusted(child, env), false, 'no file');
    writeFileSync(join(home, '.claude.json'), '{not json');
    assert.equal(await claudeFolderTrusted(child, env), false, 'unreadable');
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [parent]: { hasTrustDialogAccepted: true }, [child]: { hasTrustDialogAccepted: false } } }));
    assert.equal(await claudeFolderTrusted(child, env), false, 'a parent folder does not count');
    assert.equal(await claudeFolderTrusted(parent, env), true);
  });

  it('a Codex tab gains its session once Codex writes its rollout, and the chat view reads it', async () => {
    const created = await phone.call('session.tabs.createTerminal', { ...wt(), agent: 'codex' });
    const id = created.result.tab.id;
    const before = await tabRow(id, (t) => t.agentStatus);
    assert.equal(before.agentStatus.agentType, 'codex');
    assert.equal(before.agentStatus.providerSession, undefined, 'no session before Codex names one');
    const row = await tabRow(id, (t) => t.agentStatus?.providerSession);
    const { id: sessionId, transcriptPath } = row.agentStatus.providerSession;
    assert.ok(transcriptPath.startsWith(`${codexRoot}/`) && transcriptPath.endsWith(`-${sessionId}.jsonl`));

    const chat = phone.stream('nativeChat.subscribe', { agent: 'codex', sessionId, limit: 40 });
    const snap = await chat.until((f) => f.result?.type === 'snapshot', 15000);
    assert.deepEqual(snap.result.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
    assert.equal(snap.result.lifecycle.state, 'completed');
    await phone.call('nativeChat.unsubscribe', {});
    await chat.until((f) => f.result?.type === 'end');
  });

  it('refuses sessions it did not start, other agents, and read-only phones', async () => {
    const unknown = await phone.call('nativeChat.readSession', { agent: 'claude', sessionId: '6f1e1c32-0000-4000-8000-000000000000', transcriptPath: '/etc/passwd' });
    assert.deepEqual(unknown.result, { error: 'Transcript unavailable', notFound: true });
    const traversal = await phone.call('nativeChat.readSession', { agent: 'claude', sessionId: '../../../../etc/passwd' });
    assert.equal(traversal.result.notFound, true);
    const grok = await phone.call('nativeChat.readSession', { agent: 'grok', sessionId: 'abcdefgh-1' });
    assert.equal(grok.result.notFound, true);
    const bad = await phone.call('nativeChat.readSession', { agent: 'claude' });
    assert.equal(bad.error.code, 'invalid_argument');
    const sub = phone.stream('nativeChat.subscribe', { agent: 'codex', sessionId: 'not-a-session-of-ours' });
    const f = await sub.until((x) => x.result?.type === 'snapshot');
    assert.equal(f.result.error, 'Transcript unavailable');
    await phone.call('nativeChat.unsubscribe', {});
    const ro = await readOnly.call('nativeChat.readSession', { agent: 'claude', sessionId: 'abcdefgh-1' });
    assert.equal(ro.error.code, 'method_not_found');
  });
});
