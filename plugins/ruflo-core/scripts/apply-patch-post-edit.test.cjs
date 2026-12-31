'use strict';
/**
 * #5469: Codex apply_patch PostToolUse events carry only
 * tool_input.command (the patch text), so post-edit recorded nothing.
 * The shim now reads the affected files from the patch headers and
 * records each one once. Malformed or unrelated command text records
 * nothing, and the command text is never executed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

process.env.RUFLO_HOOK_UNIT_TEST = '1';
const { applyPatchFiles } = require('./ruflo-hook.cjs');

const SHIM = path.join(__dirname, 'ruflo-hook.cjs');
const ANTIGRAVITY_SHIM = path.join(
  __dirname, '..', '..', '..', 'v3', '@claude-flow', 'cli', 'templates', 'antigravity', 'ruflo-hook.cjs',
);
const patch = (...lines) => ['*** Begin Patch', ...lines, '*** End Patch', ''].join('\n');

test('the Antigravity template shim is the same file, fix included', () => {
  // The two copies ship to different hosts; if they drift, one host keeps
  // the #5469 bug. Byte equality is the invariant both copies started from.
  assert.deepEqual(fs.readFileSync(ANTIGRAVITY_SHIM), fs.readFileSync(SHIM));
});

test('add, update, delete and move headers name the affected files', () => {
  assert.deepEqual(applyPatchFiles(patch('*** Add File: a.txt', '+first')), ['a.txt']);
  assert.deepEqual(applyPatchFiles(patch(
    '*** Update File: src/old name.js',
    '*** Move to: src/new name.js',
    '@@',
    '-old',
    '+new',
    '*** Delete File: gone.txt',
    '*** Add File: fresh.txt',
    '+hi',
  )), ['src/new name.js', 'gone.txt', 'fresh.txt']);
});

test('duplicates collapse to one entry, in patch order', () => {
  assert.deepEqual(applyPatchFiles(patch(
    '*** Update File: a.txt', '@@', '-x', '+y',
    '*** Update File: b.txt', '@@', '-x', '+y',
    '*** Update File: a.txt', '@@', '-y', '+z',
  )), ['a.txt', 'b.txt']);
});

test('CRLF patches and an End of File marker parse', () => {
  const crlf = patch('*** Update File: a.txt', '@@', ' tail', '*** End of File').replace(/\n/g, '\r\n');
  assert.deepEqual(applyPatchFiles(crlf), ['a.txt']);
});

test('header-shaped body lines are content, not headers', () => {
  assert.deepEqual(applyPatchFiles(patch(
    '*** Add File: notes.md',
    '+*** Add File: fake.txt',
    '+*** End Patch',
  )), ['notes.md']);
  assert.deepEqual(applyPatchFiles(patch(
    '*** Update File: real.txt',
    '@@',
    ' *** Delete File: fake.txt',
    '-*** Move to: fake.txt',
  )), ['real.txt']);
});

test('malformed or unrelated command text yields no files', () => {
  const bad = [
    undefined, null, 42, {}, '',
    'echo hi',
    'apply_patch <<\'EOF\'\n*** Begin Patch\n*** Add File: a.txt\n+first\n*** End Patch\nEOF',
    '*** Add File: a.txt\n+first\n', // no envelope
    '*** Begin Patch\n*** Add File: a.txt\n+first\n', // no End Patch
    '*** Begin Patch\n*** End Patch\n', // no files
    patch('stray content', '*** Add File: a.txt', '+first'),
    patch('*** Add File:', '+first'),
    patch('*** Add File:   ', '+first'),
    patch('*** Rename File: a.txt'),
    patch('*** Move to: b.txt'),
    patch('*** Add File: a.txt', '*** Move to: b.txt', '+first'),
    patch('*** Update File: a.txt', '@@', '-x', '*** Move to: b.txt'),
    patch('*** Delete File: a.txt', '*** End of File'),
    patch('*** Update File: a.txt', '*** Move to: '),
  ];
  for (const command of bad) {
    assert.deepEqual(applyPatchFiles(command), [], JSON.stringify(command));
  }
});

/** Run the real shim in sync mode against a capture script, as in #5469. */
function runPostEdit(event, extraEnv = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-apply-patch-'));
  const capture = path.join(work, 'capture.cjs');
  const log = path.join(work, 'calls.jsonl');
  fs.writeFileSync(capture,
    "require('node:fs').appendFileSync(process.env.LOG, JSON.stringify(process.argv.slice(2)) + '\\n')");
  const env = {
    ...process.env,
    HOME: work,
    TMPDIR: work,
    RUFLO_MODS_OWNS: '',
    RUFLO_HOOK_UNIT_TEST: '', // set above for require(); the spawned shim must run main()
    RUFLO_DISABLE_HOOK_DEDUP: '1',
    RUFLO_HOOK_DEDUP_DIR: path.join(work, 'dedup'),
    RUFLO_HOOK_SYNC: '1',
    RUFLO_HOOK_CLI_OVERRIDE: `"${process.execPath}" "${capture}"`,
    LOG: log,
    ...extraEnv,
  };
  const run = (ev) => spawnSync(process.execPath, [SHIM, 'post-edit'],
    { input: JSON.stringify(ev), env, cwd: work, encoding: 'utf8', timeout: 20_000 });
  const calls = () => (fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []);
  return { work, run, calls, result: run(event) };
}

const applyPatchEvent = (toolInput, extra = {}) => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'apply_patch',
  tool_use_id: 'one',
  tool_input: toolInput,
  tool_response: 'Success. Updated the following files:\nA a.txt\n',
  ...extra,
});

test('a command-only apply_patch add reaches the recorder once (#5469)', () => {
  const { result, calls } = runPostEdit(applyPatchEvent({
    command: patch('*** Add File: a.txt', '+first'),
  }));
  assert.equal(result.status, 0);
  assert.deepEqual(calls(), [['hooks', 'post-edit', '-f', 'a.txt', '-s', 'true']]);
});

test('a multi-file patch records each file once', () => {
  const { result, calls } = runPostEdit(applyPatchEvent({
    command: patch(
      '*** Update File: a.txt', '@@', '-x', '+y',
      '*** Update File: b.txt', '*** Move to: c.txt', '@@', '-x', '+y',
      '*** Update File: a.txt', '@@', '-y', '+z',
      '*** Delete File: d.txt',
    ),
  }));
  assert.equal(result.status, 0);
  assert.deepEqual(calls(), [
    ['hooks', 'post-edit', '-f', 'a.txt', '-s', 'true'],
    ['hooks', 'post-edit', '-f', 'c.txt', '-s', 'true'],
    ['hooks', 'post-edit', '-f', 'd.txt', '-s', 'true'],
  ]);
});

test('an explicit path still wins and records exactly once', () => {
  const { result, calls } = runPostEdit(applyPatchEvent({
    file_path: 'a.txt',
    command: patch('*** Add File: other.txt', '+first'),
  }));
  assert.equal(result.status, 0);
  assert.deepEqual(calls(), [['hooks', 'post-edit', '-f', 'a.txt', '-s', 'true']]);
});

test('a failed apply_patch records success=false, never a success', () => {
  const { result, calls } = runPostEdit(applyPatchEvent(
    { command: patch('*** Update File: a.txt', '@@', '-x', '+y') },
    { hook_event_name: 'PostToolUseFailure', error: 'patch did not apply' },
  ));
  assert.equal(result.status, 0);
  assert.deepEqual(calls(), [['hooks', 'post-edit', '-f', 'a.txt', '-s', 'false']]);
});

test('malformed command text records nothing and exits 0', () => {
  for (const command of ['rm -rf /', '*** Begin Patch\n*** Add File: a.txt\n', '']) {
    const { result, calls } = runPostEdit(applyPatchEvent({ command }));
    assert.equal(result.status, 0, command);
    assert.deepEqual(calls(), [], command);
  }
});

test('patch text is never executed', () => {
  const marker = 'pwned.txt';
  const { work, result, calls } = runPostEdit(applyPatchEvent({
    command: patch('*** Add File: a.txt', `+$(touch ${marker})`, `+; touch ${marker}`),
  }));
  assert.equal(result.status, 0);
  assert.deepEqual(calls(), [['hooks', 'post-edit', '-f', 'a.txt', '-s', 'true']]);
  assert.equal(fs.existsSync(path.join(work, marker)), false);
});

test('the same event delivered twice records once', () => {
  const event = applyPatchEvent({ command: patch('*** Add File: a.txt', '+first') });
  const { run, calls } = runPostEdit(event, {
    RUFLO_DISABLE_HOOK_DEDUP: '0',
  });
  assert.equal(run(event).status, 0);
  assert.deepEqual(calls(), [['hooks', 'post-edit', '-f', 'a.txt', '-s', 'true']]);
});
