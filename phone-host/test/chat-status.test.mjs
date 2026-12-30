// Turn state for Claude/Codex tabs (chat-status.mjs): the fold over transcript lines, the tab
// status that drives the phone's Stop button, and the file watcher that feeds it.
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStatusFold, initialTabStatus, lineModel, nextTabStatus, statusFields, watchChatStatus } from '../src/chat-status.mjs';

const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8').split('\n').filter(Boolean);
const fold = (agent, lines) => { const f = createStatusFold(agent); for (const l of lines) f.line(l); return f.status; };
const until = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error('timed out');
};

describe('status fold', () => {
  const claude = fixture('claude-transcript.jsonl');

  it('Claude: a prompt opens a turn, end_turn closes it, the interrupt notice marks it interrupted', () => {
    assert.equal(fold('claude', claude.slice(0, 2)).state, 'working');
    assert.equal(fold('claude', claude.slice(0, 2)).prompt, 'List the files here');
    // a-1 is thinking with no stop_reason (looks final), then a-2 is a tool call: still the same turn.
    assert.equal(fold('claude', claude.slice(0, 3)).state, 'done');
    assert.equal(fold('claude', claude.slice(0, 4)).state, 'working');
    assert.equal(fold('claude', claude.slice(0, 6)).state, 'working', 'tool result and harness reminder keep it working');
    const done = fold('claude', claude.slice(0, 7));
    assert.equal(done.state, 'done'); assert.equal(done.interrupted, false);
    const stopped = fold('claude', claude);
    assert.equal(stopped.state, 'done'); assert.equal(stopped.interrupted, true);
  });

  it('a turn closed by end_turn does not reopen on a later stray record', () => {
    const late = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'late' }] } });
    assert.equal(fold('claude', [...claude.slice(0, 7), late]).state, 'done');
  });

  it('Claude: a slash command turn reads working from its first tool call', () => {
    const at = '2026-11-30T10:00:00.000Z';
    const slash = JSON.stringify({ type: 'user', timestamp: at, message: { role: 'user', content: '<command-message>init</command-message>\n<command-name>/init</command-name>' } });
    const tool = JSON.stringify({ type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }], stop_reason: 'tool_use' } });
    const end = JSON.stringify({ type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } });
    assert.equal(fold('claude', [...claude.slice(0, 7), slash]).state, 'done');
    assert.equal(fold('claude', [...claude.slice(0, 7), slash, tool]).state, 'working');
    assert.equal(fold('claude', [...claude.slice(0, 7), slash, tool, end]).state, 'done');
    assert.equal(fold('claude', [...claude, tool]).state, 'done', 'not after an interrupt');
  });

  it('Codex: task_started / task_complete / turn_aborted', () => {
    const codex = fixture('codex-rollout.jsonl');
    const startedAt = codex.findIndex((l) => l.includes('"task_started"'));
    const s = fold('codex', codex.slice(0, startedAt + 1));
    assert.equal(s.state, 'working');
    assert.ok(s.turnStartedAt > 0);
    assert.equal(fold('codex', codex).state, 'done');
    const aborted = JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn-1' } });
    const a = fold('codex', [...codex.slice(0, startedAt + 1), aborted]);
    assert.deepEqual([a.state, a.interrupted], ['done', true]);
  });

  it('picks up the model each agent reports', () => {
    assert.equal(lineModel('claude', { type: 'assistant', message: { model: 'claude-x-1' } }), 'claude-x-1');
    assert.equal(lineModel('claude', { type: 'assistant', message: { model: '<synthetic>' } }), null);
    assert.equal(lineModel('codex', { type: 'turn_context', payload: { model: 'gpt-x' } }), 'gpt-x');
    assert.equal(lineModel('codex', { type: 'turn_context', payload: { model: 'm'.repeat(500) } }), null);
    assert.equal(fold('codex', [JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-x' } })]).model, 'gpt-x');
  });

  it('ignores malformed lines', () => {
    const f = createStatusFold('claude');
    assert.equal(f.line('not json'), false);
    assert.equal(f.line('{"type":'), false);
    assert.equal(f.status.state, 'done');
  });
});

describe('tab status', () => {
  const working = { state: 'working', interrupted: false, model: 'm1', prompt: 'p', turnStartedAt: 1000 };

  it('starts as an idle session boundary', () => {
    const s = statusFields(initialTabStatus(5));
    assert.deepEqual([s.state, s.sessionBoundary, s.stateStartedAt, s.prompt], ['done', true, 5, '']);
    assert.deepEqual(s.stateHistory, []);
  });

  it('records each state change once, with history, and drops the boundary after a turn', () => {
    const a = nextTabStatus(initialTabStatus(5), working, true, 10);
    assert.deepEqual([a.state, a.boundary, a.since, a.turnStartedAt, a.model], ['working', false, 10, 1000, 'm1']);
    assert.equal(nextTabStatus(a, working, true, 11), a, 'unchanged → same object (no publish)');
    const b = nextTabStatus(a, { ...working, state: 'done', interrupted: true, turnStartedAt: null }, true, 20);
    const f = statusFields(b);
    assert.deepEqual([f.state, f.interrupted, f.sessionBoundary, f.stateStartedAt], ['done', true, undefined, 20]);
    assert.deepEqual(f.stateHistory.map((h) => h.state), ['done', 'working']);
    assert.equal(f.model, 'm1');
  });

  it('a working transcript with the agent gone reads done (Stop must not reach a bare shell)', () => {
    const s = nextTabStatus(initialTabStatus(5), working, false, 10);
    assert.equal(s.state, 'done');
    assert.equal(s.interrupted, false);
  });
});

describe('watchChatStatus', () => {
  it('waits for the transcript, folds it from the start, follows appends and a rewrite', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-phone-status-')));
    const file = join(dir, 's.jsonl');
    let exists = false; const seen = [];
    const stop = watchChatStatus({ agent: 'claude', pollMs: 30, resolveFile: async () => (exists ? file : null), onChange: (s) => seen.push(s) });
    try {
      const lines = fixture('claude-transcript.jsonl');
      writeFileSync(file, `${lines.slice(0, 2).join('\n')}\n`); exists = true;
      await until(() => seen.at(-1)?.state === 'working');
      appendFileSync(file, `${lines.slice(2, 7).join('\n')}\n`);
      await until(() => seen.at(-1)?.state === 'done' && seen.at(-1).interrupted === false && seen.length >= 2);
      // A half-written line is not read until it is complete.
      const last = lines.at(-1);
      appendFileSync(file, last.slice(0, 20));
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(seen.at(-1).interrupted, false);
      appendFileSync(file, `${last.slice(20)}\n`);
      await until(() => seen.at(-1)?.interrupted === true);
      writeFileSync(file, `${lines.slice(0, 2).join('\n')}\n`); // replaced: shorter than what was read
      await until(() => seen.at(-1)?.state === 'working' && seen.at(-1).interrupted === false);
    } finally { stop(); }
  });
});
