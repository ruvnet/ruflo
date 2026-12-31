// Chat-view controls end to end over the real E2EE phone client: the working/done state behind
// the Stop button (and Stop itself, two Escapes through terminal.send), the @-file picker, quick
// commands (including one that starts Claude with a prompt), tab rename and display mode.
// `claude` is a fake agent on PATH that records its argv and writes a transcript like the real one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createChatSessions } from '../src/chat-sessions.mjs';
import { createFullMethods } from '../src/full-methods.mjs';
import { decodePairingOffer } from '../src/offer.mjs';
import { mintPairing } from '../src/pairing.mjs';
import { createProjectCatalog, resolveProjects } from '../src/projects.mjs';
import { startPhoneHost } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';
import { createTerminalManager, loadPty } from '../src/terminals.mjs';
import { connectPhone } from './helpers/phone-client.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-phone-controls-')));

// Opens a turn at once (a prompt line), then waits; an Escape on its terminal ends the turn with
// Claude's interrupt notice. A prompt passed on argv becomes the turn's prompt.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const args = process.argv.slice(2);
const id = args[args.indexOf('--session-id') + 1];
fs.writeFileSync(path.join(process.env.FAKE_ARGV_DIR, id + '.json'), JSON.stringify(args));
const dir = path.join(process.env.FAKE_CLAUDE_ROOT, process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, id + '.jsonl');
const rest = args.filter((a, i) => a !== '--session-id' && args[i - 1] !== '--session-id');
const at = () => new Date().toISOString();
const line = (r) => fs.appendFileSync(file, JSON.stringify({ ...r, timestamp: at(), sessionId: id }) + '\\n');
line({ type: 'user', uuid: 'u-1', message: { role: 'user', content: rest[0] ?? 'keep going' } });
line({ type: 'assistant', uuid: 'a-1', message: { id: 'm1', role: 'assistant', model: 'claude-fake-1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }], stop_reason: 'tool_use' } });
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let stopped = false;
process.stdin.on('data', (d) => {
  if (stopped || !d.includes(0x1b)) return;
  stopped = true;
  line({ type: 'user', uuid: 'u-2', interruptedMessageId: 'm1', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
});
setTimeout(() => {}, 60000);
`;

describe('chat controls over the phone connection', () => {
  let store; let stateDir; let host; let terminals; let worktreeId; let repoDir; let phone; let readOnly; let argvDir; let tabs;
  const saved = { PATH: process.env.PATH, SHELL: process.env.SHELL, HOME: process.env.HOME };
  const wt = () => ({ worktree: `id:${worktreeId}` });

  before(async () => {
    const bin = tmp();
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE); chmodSync(join(bin, 'claude'), 0o755);
    const claudeRoot = tmp(); argvDir = tmp();
    Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, SHELL: '/bin/sh', HOME: tmp(), FAKE_CLAUDE_ROOT: claudeRoot, FAKE_ARGV_DIR: argvDir });

    repoDir = tmp();
    const g = (...a) => execFileSync('git', ['-C', repoDir, ...a], { stdio: 'pipe' });
    g('init', '-q', '-b', 'main');
    mkdirSync(join(repoDir, 'src/deep'), { recursive: true });
    mkdirSync(join(repoDir, 'node_modules/pkg'), { recursive: true });
    writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(repoDir, 'README.md'), '# r\n');
    writeFileSync(join(repoDir, 'src/main.mjs'), '');
    writeFileSync(join(repoDir, 'src/deep/readme-notes.txt'), '');
    writeFileSync(join(repoDir, 'src/logo.png'), '');
    writeFileSync(join(repoDir, 'node_modules/pkg/index.js'), '');
    symlinkSync(tmpdir(), join(repoDir, 'outside'));
    symlinkSync(join(repoDir, 'src'), join(repoDir, 'src-link'));
    g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    writeFileSync(join(repoDir, 'untracked.md'), '');
    const projects = createProjectCatalog(await resolveProjects({ projects: [repoDir] }));
    worktreeId = (await projects.worktreePs({})).worktrees[0].worktreeId;

    store = openStore({ dir: tmp() }); stateDir = tmp();
    terminals = createTerminalManager({ pty: await loadPty() });
    const chatSessions = createChatSessions({ roots: { claude: [claudeRoot], codex: [tmp()] }, pollMs: 100, maxPollMs: 200 });
    const fullMethods = createFullMethods({ terminals, projects, chatSessions, chatPollMs: 100, stateDir });
    host = await startPhoneHost({ store, bind: '127.0.0.1', port: 0, projects, fullMethods });
    phone = await connectPhone(decodePairingOffer(mintPairing({ store, endpoint: host.endpoint, name: 'Full', access: 'full' }).url));
    readOnly = await connectPhone(decodePairingOffer(mintPairing({ store, endpoint: host.endpoint, name: 'RO' }).url));
    tabs = phone.stream('session.tabs.subscribe', wt());
    await tabs.until((f) => f.result?.type === 'snapshot');
  });

  after(async () => {
    await phone?.close(); await readOnly?.close(); terminals?.closeAll(); await host?.close();
    Object.assign(process.env, saved);
    for (const k of ['FAKE_CLAUDE_ROOT', 'FAKE_ARGV_DIR']) delete process.env[k];
  });

  const tabRow = async (id, pred) => (await tabs.until((f) => f.result?.type === 'updated'
    && f.result.tabs.some((t) => t.id === id && pred(t)), 15000)).result.tabs.find((t) => t.id === id);

  it('reports a Claude turn as working, and Stop (two Escapes) ends it as interrupted', async () => {
    const created = await phone.call('session.tabs.createTerminal', { ...wt(), agent: 'claude' });
    const id = created.result.tab.id;
    const working = (await tabRow(id, (t) => t.agentStatus?.state === 'working')).agentStatus;
    assert.equal(working.prompt, 'keep going');
    assert.equal(working.model, 'claude-fake-1');
    assert.equal(working.sessionBoundary, undefined);
    assert.ok(working.turnStartedAt > 0);
    for (const n of [1, 2]) await phone.call('terminal.send', { terminal: created.result.tab.terminal, text: '\x1b', step: n });
    const done = (await tabRow(id, (t) => t.agentStatus?.state === 'done' && t.agentStatus.stateHistory.length > 0)).agentStatus;
    assert.equal(done.interrupted, true);
    assert.deepEqual(done.stateHistory.map((h) => h.state), ['done', 'working']);
    await phone.call('session.tabs.close', { ...wt(), tabId: id });
  });

  it('serves the @-file picker from the workspace only', async () => {
    const list = (await phone.call('files.list', wt())).result;
    const paths = list.files.map((f) => f.relativePath);
    assert.equal(list.rootPath, repoDir);
    for (const p of ['README.md', 'src/main.mjs', 'untracked.md']) assert.ok(paths.includes(p), p);
    assert.ok(!paths.some((p) => p.startsWith('node_modules/') || p.startsWith('.git/')));
    assert.deepEqual(list.files.find((f) => f.relativePath === 'src/logo.png'), { relativePath: 'src/logo.png', basename: 'logo.png', kind: 'binary' });

    const hits = (await phone.call('files.searchPaths', { ...wt(), query: 'readme', limit: 16 })).result;
    assert.deepEqual(hits.files.map((f) => f.relativePath), ['README.md', 'src/deep/readme-notes.txt']);
    assert.equal(hits.totalCount, 2);
    const one = (await phone.call('files.searchPaths', { ...wt(), query: 'src', limit: 1 })).result;
    assert.equal(one.files.length, 1); assert.equal(one.truncated, true);
    for (const bad of [{ limit: 0 }, { limit: 33 }, { limit: 1.5 }, { query: 'x'.repeat(257) }, { query: 7 }]) {
      assert.equal((await phone.call('files.searchPaths', { ...wt(), ...bad })).error.code, 'invalid_argument', JSON.stringify(bad).slice(0, 40));
    }
    assert.equal((await phone.call('files.list', { worktree: 'id:repo_x::/etc' })).error.code, 'worktree_not_found');
  });

  it('lists directories without leaving the workspace', async () => {
    const root = (await phone.call('files.readDir', { ...wt(), relativePath: '' })).result;
    const names = root.map((e) => e.name);
    assert.ok(!names.includes('.git'));
    assert.deepEqual(root.find((e) => e.name === 'src'), { name: 'src', isDirectory: true, isSymlink: false });
    assert.deepEqual(root.find((e) => e.name === 'outside'), { name: 'outside', isDirectory: false, isSymlink: true }, 'a link out is not browsable');
    assert.deepEqual(root.find((e) => e.name === 'src-link'), { name: 'src-link', isDirectory: true, isSymlink: true });
    assert.ok((await phone.call('files.readDir', { ...wt(), relativePath: 'src/deep' })).result.some((e) => e.name === 'readme-notes.txt'));
    assert.equal((await phone.call('files.readDir', { ...wt(), relativePath: 'outside' })).error.code, 'forbidden');
    for (const rel of ['..', '../', 'src/../..', '/etc', 'src/./deep', 'a//b']) {
      assert.equal((await phone.call('files.readDir', { ...wt(), relativePath: rel })).error.code, 'invalid_argument', rel);
    }
    assert.equal((await phone.call('files.readDir', { ...wt(), relativePath: '.git' })).error.code, 'forbidden');
    assert.equal((await phone.call('files.readDir', { ...wt(), relativePath: 'nope' })).error.code, 'not_found');
  });

  it('keeps quick commands in a private file, validated', async () => {
    assert.deepEqual((await phone.call('settings.getTerminalQuickCommands')).result, { terminalQuickCommands: [] });
    const cmd = { id: 'qc-1', label: 'Status', action: 'terminal-command', command: 'git status', appendEnter: true, scope: { type: 'global' } };
    const up = await phone.call('settings.updateTerminalQuickCommands', { mutation: { type: 'upsert', command: cmd } });
    assert.deepEqual(up.result.terminalQuickCommands, [cmd]);
    const ask = { id: 'qc-2', label: 'Ask', action: 'agent-prompt', agent: 'claude', prompt: 'explain', scope: { type: 'repo', repoId: 'r1' } };
    await phone.call('settings.updateTerminalQuickCommands', { mutation: { type: 'upsert', command: ask } });
    const file = join(stateDir, 'quick-commands.json');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [cmd, ask]);
    const bad = [
      { type: 'upsert', command: { ...cmd, extra: 1 } },
      { type: 'upsert', command: { ...cmd, command: 'x'.repeat(4001) } },
      { type: 'upsert', command: { ...ask, agent: 'gemini' } },
      { type: 'upsert', command: { ...cmd, scope: { type: 'repo' } } },
      { type: 'rename', id: 'qc-1' },
    ];
    for (const mutation of bad) assert.equal((await phone.call('settings.updateTerminalQuickCommands', { mutation })).error.code, 'invalid_argument');
    const del = await phone.call('settings.updateTerminalQuickCommands', { mutation: { type: 'delete', id: 'qc-1' } });
    assert.deepEqual(del.result.terminalQuickCommands, [ask]);
  });

  it('starts Claude with a quick command prompt as one argument, never as shell code', async () => {
    const prompt = "it's $(touch pwned) `id`; echo \"x\"\n-- second line";
    const created = await phone.call('session.tabs.createTerminal', { ...wt(), agent: 'claude', agentPrompt: prompt, activate: false, select: true });
    assert.equal(created.ok, true);
    const row = await tabRow(created.result.tab.id, (t) => t.agentStatus?.providerSession);
    const argvFile = join(argvDir, `${row.agentStatus.providerSession.id}.json`);
    const deadline = Date.now() + 20000;
    while (!existsSync(argvFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
    assert.deepEqual(argv.slice(-1), [prompt]);
    assert.equal(existsSync(join(repoDir, 'pwned')), false);
    const leading = await phone.call('session.tabs.createTerminal', { ...wt(), agent: 'claude', agentPrompt: '--dangerously-skip-permissions' });
    const lrow = await tabRow(leading.result.tab.id, (t) => t.agentStatus?.providerSession);
    const lfile = join(argvDir, `${lrow.agentStatus.providerSession.id}.json`);
    while (!existsSync(lfile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.ok(!JSON.parse(readFileSync(lfile, 'utf8')).includes('--dangerously-skip-permissions'), 'never an option');
    // Longer than a tty line (~4 KB) once encoded: typed, it would be cut off mid-quote.
    const long = `${'é'.repeat(5990)} end`;
    const big = await phone.call('session.tabs.createTerminal', { ...wt(), agent: 'claude', agentPrompt: long });
    const brow = await tabRow(big.result.tab.id, (t) => t.agentStatus?.providerSession);
    const bfile = join(argvDir, `${brow.agentStatus.providerSession.id}.json`);
    while (!existsSync(bfile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(JSON.parse(readFileSync(bfile, 'utf8')).at(-1), long);
    assert.equal((await phone.call('session.tabs.createTerminal', { ...wt(), agentPrompt: 'hi' })).error.code, 'invalid_argument');
    assert.equal((await phone.call('session.tabs.createTerminal', { ...wt(), agent: 'claude', agentPrompt: 'x'.repeat(6001) })).error.code, 'invalid_argument');
    for (const t of [created, leading, big]) await phone.call('session.tabs.close', { ...wt(), tabId: t.result.tab.id });
  });

  it('renames a tab and switches its display mode', async () => {
    const created = await phone.call('session.tabs.createTerminal', wt());
    const { id, terminal } = created.result.tab;
    const r = await phone.call('terminal.rename', { terminal, title: '  Build\u0007 logs ' });
    assert.deepEqual(r.result.rename, { handle: terminal, tabId: id, title: 'Build logs' });
    assert.equal((await tabRow(id, (t) => t.title === 'Build logs')).title, 'Build logs');
    await phone.call('terminal.rename', { terminal, title: null });
    assert.notEqual((await tabRow(id, (t) => t.title !== 'Build logs')).title, 'Build logs');
    assert.equal((await phone.call('terminal.rename', { terminal, title: 5 })).error.code, 'invalid_argument');

    const d = await phone.call('terminal.setDisplayMode', { terminal, mode: 'desktop' });
    assert.equal(d.result.mode, 'desktop');
    const t = terminals.get(terminal);
    const before = [t.cols, t.rows];
    await phone.call('terminal.updateViewport', { terminal, viewport: { cols: 40, rows: 10 } });
    assert.deepEqual([t.cols, t.rows], before, 'desktop mode keeps the size');
    await phone.call('terminal.setDisplayMode', { terminal, mode: 'auto', viewport: { cols: 50, rows: 12 } });
    assert.deepEqual([t.cols, t.rows], [50, 12]);
    assert.equal((await phone.call('terminal.setDisplayMode', { terminal, mode: 'tablet' })).error.code, 'invalid_argument');
    await phone.call('session.tabs.close', { ...wt(), tabId: id });
  });

  it('gives a read-only phone none of these methods', async () => {
    const methods = ['files.list', 'files.searchPaths', 'files.readDir', 'settings.getTerminalQuickCommands',
      'settings.updateTerminalQuickCommands', 'terminal.rename', 'terminal.setDisplayMode'];
    for (const m of methods) assert.equal((await readOnly.call(m, wt())).error.code, 'method_not_found', m);
  });
});
