'use strict';
/**
 * #5473: the shim decoded each stdin read as UTF-8 on its own, so a
 * character split across reads became replacement characters. The JSON
 * still parsed, and post-edit recorded the corrupted path. One streaming
 * decoder now reads the whole event; malformed, truncated, or interrupted
 * input records nothing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

process.env.RUFLO_HOOK_UNIT_TEST = '1';
const { readStdinRaw } = require('./ruflo-hook.cjs');

const SHIM = path.join(__dirname, 'ruflo-hook.cjs');

/** A readSync that serves `data` in slices of at most `size` bytes. */
function shortReads(data, size) {
  let offset = 0;
  return (fd, buffer, bufferOffset, length) => {
    const n = Math.min(size, length, data.length - offset);
    data.copy(buffer, bufferOffset, offset, offset + n);
    offset += n;
    return n;
  };
}

test('short reads never split a character (#5473)', () => {
  const event = JSON.stringify({ tool_input: { file_path: 'café-界-🚀.txt' } });
  const data = Buffer.from(event, 'utf8');
  for (const size of [1, 2, 3, 5, 64 * 1024]) {
    assert.equal(readStdinRaw(shortReads(data, size)), event, `read size ${size}`);
  }
});

test('malformed, truncated, and interrupted input reads as empty (#5473)', () => {
  const event = Buffer.from(JSON.stringify({ tool_input: { file_path: 'café.txt' } }), 'utf8');
  const at = event.indexOf(Buffer.from('é', 'utf8'));
  const malformed = Buffer.concat([event.subarray(0, at), Buffer.from([0xff]), event.subarray(at + 2)]);
  assert.equal(readStdinRaw(shortReads(malformed, 64 * 1024)), '');
  // First byte of é, then the rest of the JSON: an invalid sequence.
  const truncated = Buffer.concat([event.subarray(0, at + 1), event.subarray(at + 2)]);
  assert.equal(readStdinRaw(shortReads(truncated, 64 * 1024)), '');
  // A lone first byte at EOF never completes.
  assert.equal(readStdinRaw(shortReads(event.subarray(0, at + 1), 64 * 1024)), '');
  // A read error after a complete event still discards it.
  let served = false;
  const interrupted = (fd, buffer, bufferOffset, length) => {
    if (served) throw new Error('interrupted');
    served = true;
    return shortReads(event, 64 * 1024)(fd, buffer, bufferOffset, length);
  };
  assert.equal(readStdinRaw(interrupted), '');
  assert.equal(readStdinRaw(shortReads(Buffer.alloc(0), 64 * 1024)), '');
});

/** Serve `data` in one read, then throw `code` on every later read. */
function thenThrow(data, code, times = Infinity) {
  let served = false;
  let thrown = 0;
  const rest = shortReads(data, 64 * 1024);
  return (fd, buffer, bufferOffset, length) => {
    if (!served) { served = true; return rest(fd, buffer, bufferOffset, length); }
    if (thrown < times) { thrown++; throw Object.assign(new Error(code), { code }); }
    return 0;
  };
}

test('EOF thrown at the end of a pipe ends the read and keeps the event', () => {
  const event = JSON.stringify({ tool_input: { file_path: 'café.txt' } });
  assert.equal(readStdinRaw(thenThrow(Buffer.from(event, 'utf8'), 'EOF')), event);
});

test('EAGAIN waits and reads again; endless EAGAIN gives up empty', () => {
  const event = JSON.stringify({ tool_input: { file_path: 'a.txt' } });
  let sleeps = 0;
  const sleep = () => { sleeps++; };
  assert.equal(readStdinRaw(thenThrow(Buffer.from(event, 'utf8'), 'EAGAIN', 3), sleep), event);
  assert.equal(sleeps, 3);
  sleeps = 0;
  assert.equal(readStdinRaw(thenThrow(Buffer.from(event, 'utf8'), 'EAGAIN'), sleep), '');
  assert.equal(sleeps, 200);
});

/** Run the real shim in sync mode with `data` as a regular file on stdin. */
function runPostEdit(data) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-stdin-utf8-'));
  const capture = path.join(work, 'capture.cjs');
  const log = path.join(work, 'calls.jsonl');
  const input = path.join(work, 'event.json');
  fs.writeFileSync(capture,
    "require('node:fs').appendFileSync(process.env.LOG, JSON.stringify(process.argv.slice(2)) + '\\n')");
  fs.writeFileSync(input, data);
  const fd = fs.openSync(input, 'r');
  const env = {
    ...process.env,
    HOME: work,
    TMPDIR: work,
    RUFLO_MODS_OWNS: '',
    RUFLO_HOOK_UNIT_TEST: '', // set above for require(); the spawned shim must run main()
    RUFLO_DISABLE_HOOK_DEDUP: '1',
    RUFLO_HOOK_DEDUP_DIR: path.join(work, 'dedup'),
    RUFLO_HOOK_SYNC: '1',
    RUFLO_HOOK_SKIP_NPX: '1',
    RUFLO_HOOK_CLI_OVERRIDE: `"${process.execPath}" "${capture}"`,
    LOG: log,
  };
  const result = spawnSync(process.execPath, [SHIM, 'post-edit'],
    { stdio: [fd, 'pipe', 'pipe'], env, cwd: work, encoding: 'utf8', timeout: 20_000 });
  fs.closeSync(fd);
  const calls = fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return { result, calls };
}

/** A post-edit event whose file_path character starts at byte `start`. */
function eventAt(start, filePath, character) {
  const event = {
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_use_id: `utf8-${start}-${character.codePointAt(0)}`,
    padding: '',
    tool_input: { file_path: filePath },
  };
  const target = Buffer.from(character, 'utf8');
  event.padding = 'x'.repeat(start - Buffer.from(JSON.stringify(event), 'utf8').indexOf(target));
  const data = Buffer.from(JSON.stringify(event), 'utf8');
  assert.equal(data.indexOf(target), start);
  return data;
}

test('a character split at the 64 KiB read boundary keeps its path (#5473)', () => {
  // Every interior split of a two-, three-, and four-byte character, plus
  // the unsplit controls on either side of the boundary.
  const cases = [
    ['café.txt', 'é', [65534, 65535, 65536]],
    ['a界b.txt', '界', [65533, 65534, 65535, 65536]],
    ['a🚀b.txt', '🚀', [65532, 65533, 65534, 65535, 65536]],
  ];
  for (const [filePath, character, starts] of cases) {
    for (const start of starts) {
      const { result, calls } = runPostEdit(eventAt(start, filePath, character));
      assert.equal(result.status, 0, `${filePath} at ${start}`);
      assert.deepEqual(calls, [['hooks', 'post-edit', '-f', filePath, '-s', 'true']],
        `${filePath} at ${start}`);
    }
  }
});

test('ordinary single-read input records as before (#5473)', () => {
  const event = {
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_use_id: 'utf8-ascii',
    tool_input: { file_path: 'plain.txt' },
  };
  const { result, calls } = runPostEdit(Buffer.from(JSON.stringify(event), 'utf8'));
  assert.equal(result.status, 0);
  assert.deepEqual(calls, [['hooks', 'post-edit', '-f', 'plain.txt', '-s', 'true']]);
});

test('malformed or empty input earns no edit credit (#5473)', () => {
  const event = Buffer.from(JSON.stringify({
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_use_id: 'utf8-malformed',
    tool_input: { file_path: 'café.txt' },
  }), 'utf8');
  const at = event.indexOf(Buffer.from('é', 'utf8'));
  const malformed = Buffer.concat([event.subarray(0, at), Buffer.from([0xff]), event.subarray(at + 2)]);
  for (const data of [malformed, Buffer.alloc(0)]) {
    const { result, calls } = runPostEdit(data);
    assert.equal(result.status, 0);
    assert.deepEqual(calls, []);
  }
});
