import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFullMethods, submitDelayMs } from '../src/full-methods.mjs';

// A fake terminal manager that records each write and when it happened.
function fakeTerminals() {
  const writes = [];
  const t = { handle: 'term-1', exited: null };
  return {
    writes,
    get: (h) => (h === t.handle ? t : null),
    write: (_t, s) => { writes.push({ s, at: Date.now() }); return Buffer.byteLength(s); },
    list: () => [], close() {}, closeAll() {}, listen: () => () => {}, scrollback: () => '', resize() {},
  };
}

describe('terminal.send submits like Orca', () => {
  it('writes Enter separately, after the paste settles, so a TUI agent submits instead of pasting it', async () => {
    const terms = fakeTerminals();
    const m = createFullMethods({ terminals: terms, projects: { list: () => [] }, detect: () => [] });
    const r = await m['terminal.send']({ terminal: 'term-1', text: 'Reply with pong', enter: true });
    assert.deepEqual(terms.writes.map((w) => w.s), ['Reply with pong', '\r']);
    assert.ok(terms.writes[1].at - terms.writes[0].at >= 450, 'Enter waits for the paste to settle');
    assert.equal(r.send.bytesWritten, 16);
    assert.equal(r.send.accepted, true);
  });

  it('keeps sends in order, so a keystroke cannot overtake a delayed Enter', async () => {
    const terms = fakeTerminals();
    const m = createFullMethods({ terminals: terms, projects: { list: () => [] }, detect: () => [] });
    const a = m['terminal.send']({ terminal: 'term-1', text: 'first', enter: true });
    const b = m['terminal.send']({ terminal: 'term-1', text: 'x' });
    await Promise.all([a, b]);
    assert.deepEqual(terms.writes.map((w) => w.s), ['first', '\r', 'x']);
  });

  it('sends a bare Enter or keystroke at once', async () => {
    const terms = fakeTerminals();
    const m = createFullMethods({ terminals: terms, projects: { list: () => [] }, detect: () => [] });
    const t0 = Date.now();
    await m['terminal.send']({ terminal: 'term-1', text: '', enter: true });
    await m['terminal.send']({ terminal: 'term-1', text: 'q' });
    assert.deepEqual(terms.writes.map((w) => w.s), ['\r', 'q']);
    assert.ok(Date.now() - t0 < 200);
  });

  it('scales the wait with the paste size, as Orca does', () => {
    assert.equal(submitDelayMs('hi', 'linux'), 501);
    assert.equal(submitDelayMs('x'.repeat(40960), 'linux'), 511);
    assert.equal(submitDelayMs('x'.repeat(6400), 'win32'), 601);
  });
});
