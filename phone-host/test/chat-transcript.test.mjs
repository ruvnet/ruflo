import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sanitizeBlock } from '../src/chat-methods.mjs';
import { claudeProjectSlug, confinedFile, createChatSessions } from '../src/chat-sessions.mjs';
import { newIncrementalState, readAppended, readTail, watchTranscript } from '../src/chat-transcript.mjs';

const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-phone-chat-')));
const write = (text) => { const f = join(tmp(), 'transcript.jsonl'); writeFileSync(f, text); return f; };
const texts = (m) => m.blocks.map((b) => b.text ?? b.output ?? b.name).join('|');

describe('chat view: transcript decoding (Orca wire shape)', () => {
  it('decodes a Claude transcript into messages, newest lifecycle first', async () => {
    const r = await readTail(write(fixture('claude-transcript.jsonl')), 'claude', { limit: 40 });
    assert.deepEqual(r.messages.map((m) => [m.id, m.role]), [
      ['u-1', 'user'], ['a-1', 'assistant'], ['a-2', 'assistant'], ['u-2', 'tool'],
      ['a-3', 'assistant'], ['u-4', 'user'], ['u-5', 'system'],
    ], 'the injected isMeta reminder is dropped');
    assert.deepEqual(r.messages[0], {
      id: 'u-1', role: 'user', blocks: [{ type: 'text', text: 'List the files here' }],
      timestamp: Date.parse('2026-11-30T10:00:00.000Z'), source: 'transcript',
    });
    assert.deepEqual(r.messages[2].blocks, [{ type: 'tool-call', name: 'Bash', input: { command: 'ls' }, callId: 'toolu_1' }]);
    assert.deepEqual(r.messages[3].blocks, [{ type: 'tool-result', output: 'README.md\nsrc', callId: 'toolu_1' }]);
    assert.equal(r.messages[3].parentId, 'a-2');
    assert.equal(texts(r.messages[5]), 'some pasted text', 'a whole pasted block is unwrapped');
    assert.equal(texts(r.messages[6]), 'Conversation interrupted');
    assert.deepEqual(r.lifecycle, { state: 'interrupted', turnId: 'msg_3', timestamp: Date.parse('2026-11-30T10:00:06.000Z') });
    assert.equal(r.hasMore, false);
  });

  it('decodes a Codex rollout once per message (item_completed rows, not response_item duplicates)', async () => {
    const r = await readTail(write(fixture('codex-rollout.jsonl')), 'codex', { limit: 40 });
    assert.deepEqual(r.messages.map((m) => [m.role, texts(m)]), [
      ['user', 'What is 2+2?'], ['assistant', 'shell'], ['tool', '4\n'], ['assistant', '2+2 is 4.'],
    ]);
    assert.equal(r.messages[0].id, 'user-item-1');
    assert.equal(r.messages[1].blocks[0].callId, 'call_1');
    assert.equal(r.messages[1].blocks[0].input, '{"command":["echo","4"]}');
    assert.deepEqual(r.lifecycle, { state: 'completed', turnId: 'turn-1', timestamp: Date.parse('2026-11-30T10:00:03.300Z') });
  });

  it('pages older history with the byte cursor', async () => {
    const f = write(fixture('claude-transcript.jsonl'));
    const tail = await readTail(f, 'claude', { limit: 2 });
    assert.deepEqual(tail.messages.map((m) => m.id), ['u-4', 'u-5']);
    assert.equal(tail.hasMore, true);
    const older = await readTail(f, 'claude', { limit: 3, endOffset: tail.beforeOffset, includeTrailingLine: true });
    assert.deepEqual(older.messages.map((m) => m.id), ['a-2', 'u-2', 'a-3']);
    assert.equal(older.hasMore, true);
  });

  it('reads appends incrementally and holds a half-written line until it is complete', async () => {
    const lines = fixture('claude-transcript.jsonl').split('\n');
    const f = write(lines.slice(0, 3).join('\n') + '\n');
    const first = await readTail(f, 'claude', { limit: 40 });
    const state = Object.assign(newIncrementalState(), { offset: first.consumedTo, pendingStart: first.consumedTo });
    appendFileSync(f, lines[3].slice(0, 40));
    assert.deepEqual((await readAppended(f, 'claude', state)).messages, []);
    appendFileSync(f, `${lines[3].slice(40)}\n`);
    const r = await readAppended(f, 'claude', state);
    assert.deepEqual(r.messages.map((m) => m.id), ['a-2']);
    assert.deepEqual(first.messages.map((m) => m.id), ['u-1', 'a-1']);
  });

  it('watches a file: snapshot, then appends, then a replacement when it is rewritten', async () => {
    const lines = fixture('claude-transcript.jsonl').split('\n');
    const f = write(lines.slice(0, 2).join('\n') + '\n');
    const frames = [];
    const seen = (n) => new Promise((ok) => { const t = setInterval(() => { if (frames.length >= n) { clearInterval(t); ok(); } }, 10); });
    const stop = watchTranscript({
      filePath: f, agent: 'claude', limit: 40, pollMs: 30,
      onSnapshot: (r) => frames.push(['snapshot', r.messages.map((m) => m.id)]),
      onAppend: (m) => frames.push(['appended', m.map((x) => x.id)]),
      onReplace: (r) => frames.push(['replacement', r.messages.map((m) => m.id)]),
    });
    try {
      await seen(1);
      appendFileSync(f, `${lines[2]}\n`);
      await seen(2);
      writeFileSync(f, `${lines[1]}\n`);
      await seen(3);
    } finally { stop(); }
    assert.deepEqual(frames, [['snapshot', ['u-1']], ['appended', ['a-1']], ['replacement', ['u-1']]]);
  });

  it('clips long bodies and drops inline image bytes like Orca does for phones', () => {
    assert.match(sanitizeBlock({ type: 'tool-result', output: 'x'.repeat(5000) }).output, /\n… \(truncated\)$/);
    assert.equal(sanitizeBlock({ type: 'tool-result', output: 'x'.repeat(5000) }).output.length, 4000 + '\n… (truncated)'.length);
    assert.deepEqual(sanitizeBlock({ type: 'image-ref', url: 'data:image/png;base64,AAAA', path: '/tmp/a.png' }), { type: 'image-ref', path: '/tmp/a.png' });
    const call = sanitizeBlock({ type: 'tool-call', name: 'Write', input: { content: 'y'.repeat(9000) } });
    assert.ok(call.input.content.length < 4100);
  });
});

describe('chat view: transcript confinement', () => {
  it('reads only files inside the agent root, after symlinks', async () => {
    const root = tmp(); const outside = tmp();
    writeFileSync(join(outside, 'secret.jsonl'), '{}\n');
    mkdirSync(join(root, 'p'));
    writeFileSync(join(root, 'p', 'ok.jsonl'), '{}\n');
    symlinkSync(join(outside, 'secret.jsonl'), join(root, 'p', 'link.jsonl'));
    assert.equal(await confinedFile(join(root, 'p', 'ok.jsonl'), [root]), join(root, 'p', 'ok.jsonl'));
    assert.equal(await confinedFile(join(root, 'p', 'link.jsonl'), [root]), null, 'a symlink out of the root is refused');
    assert.equal(await confinedFile(join(root, 'p', '..', '..', outside.split('/').pop(), 'secret.jsonl'), [root]), null);
    assert.equal(await confinedFile(join(outside, 'secret.jsonl'), [root]), null);
  });

  it('finds only sessions this host started, by exact agent and id', async () => {
    const claudeRoot = tmp(); const cwd = tmp();
    const sessions = createChatSessions({ roots: { claude: [claudeRoot], codex: [tmp()] } });
    const s = sessions.startClaude({ cwd });
    assert.equal(s.transcriptPath, join(claudeRoot, claudeProjectSlug(cwd), `${s.sessionId}.jsonl`));
    assert.equal(sessions.find('claude', s.sessionId), s);
    assert.equal(sessions.find('codex', s.sessionId), null);
    assert.equal(sessions.find('claude', '00000000-0000-4000-8000-000000000000'), null);
    assert.equal(sessions.find('claude', '../../../etc/passwd'), null);
    assert.equal(sessions.find('grok', s.sessionId), null);
    assert.equal(await sessions.resolveFile(s), null, 'nothing to read before the agent writes');
    mkdirSync(join(claudeRoot, claudeProjectSlug(cwd)));
    const outside = join(tmp(), 'x.jsonl'); writeFileSync(outside, '{}\n');
    symlinkSync(outside, s.transcriptPath);
    assert.equal(await sessions.resolveFile(s), null, 'the session file may not point out of the root');
  });
});
