#!/usr/bin/env node
/**
 * Regression guard: the Stop hook stores the cost of the session that fired it. The hook threw the
 * event away, and track.mjs took the newest transcript of the directory the hook ran in. Claude
 * Code runs hooks where the session's shell last `cd`ed to, so after a `cd` that was no transcript
 * or an old one, and with two sessions in one project it was the one that wrote last.
 *
 * Hermetic: fake HOME, no network. The record is read from TRACK_OUT under TRACK_DRY_RUN=1; the
 * two store cases use a fake POSIX `ruflo` on PATH and are skipped on Windows.
 *
 * Usage: node plugins/ruflo-cost-tracker/scripts/test-stop-hook-session.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeProjectPath } from './_encode-project-path.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
let failed = 0;
const test = (name, fn) => { try { fn(); console.log(`ok   ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}\n     ${error.message}`); } };

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cost-stop-hook-')));
const home = join(TMP, 'home');
const project = join(TMP, 'project');
const sub = join(project, 'packages', 'api');
const ownSub = join(project, 'packages', 'web'); // has an old session of its own
const bin = join(TMP, 'bin');
for (const dir of [sub, ownSub, bin]) mkdirSync(dir, { recursive: true });

/** One session of one Opus 5.5 response, last written `minutesAgo`. Returns its transcript. */
function session(id, cwd, minutesAgo, projects = join(home, '.claude', 'projects')) {
  const file = join(projects, encodeProjectPath(cwd), `${id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ type: 'assistant', sessionId: id, cwd, requestId: `r-${id}`, timestamp: '2026-12-31T00:00:00.000Z',
    message: { id: `m-${id}`, role: 'assistant', model: 'claude-opus-5-5', usage: { input_tokens: 0, output_tokens: 1000 } } })}\n`);
  const at = Date.now() / 1000 - minutesAgo * 60;
  utimesSync(file, at, at);
  return file;
}
const mine = session('mine', project, 5);
session('parallel', project, 1);
session('old', ownSub, 600);
const elsewhere = session('elsewhere', project, 5, join(TMP, 'config', 'projects'));

const OUT = join(TMP, 'record.json');
const MARK = join(TMP, 'store-cwd');
writeFileSync(join(bin, 'ruflo'), `#!/bin/sh\npwd -P > "${MARK}"\n`, { mode: 0o755 });
const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: join(HERE, '..'), CLAUDE_PROJECT_DIR: project, TRACK_OUT: OUT, TRACK_DRY_RUN: '1' };
for (const k of ['TRACK_SESSION', 'TRACK_CWD', 'TRACK_QUIET', 'COST_PRICES', 'NODE_OPTIONS', 'CLAUDE_CONFIG_DIR', 'CLAUDE_FLOW_CWD', 'CLI_CORE', 'RUFLO_PLUGIN_SKIP_PATH_CLI']) delete env[k];

/** Fire the Stop hook in `cwd`; returns the id of the session it recorded, or null. */
function stop(cwd, event, extra = {}) {
  rmSync(OUT, { force: true });
  const r = spawnSync(process.execPath, [join(HERE, 'ruflo-hook.cjs')], { cwd, input: event && JSON.stringify(event), encoding: 'utf-8', timeout: 30_000, env: { ...env, ...extra } });
  assert.equal(r.status, 0, r.stderr);
  return existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf-8')).sessionId : null;
}
const event = (session_id, transcript_path, cwd = project) => ({ session_id, transcript_path, cwd, hook_event_name: 'Stop' });

test('after a `cd` into a subfolder', () => assert.equal(stop(sub, event('mine', mine, sub)), 'mine'));
test('after a `cd` into a subfolder that has an old session of its own', () => assert.equal(stop(ownSub, event('mine', mine, ownSub)), 'mine'));
test('while another session writes in the same project', () => assert.equal(stop(project, event('mine', mine)), 'mine'));
test('with the transcripts outside ~/.claude (CLAUDE_CONFIG_DIR)', () => assert.equal(stop(project, event('elsewhere', elsewhere)), 'elsewhere'));
test('the same, and no ~/.claude at all', () => assert.equal(stop(project, event('elsewhere', elsewhere), { HOME: TMP, USERPROFILE: TMP }), 'elsewhere'));
test('a session without a transcript is not recorded as another one', () => assert.equal(stop(project, event('gone', join(dirname(mine), 'gone.jsonl'))), null));

// No usable event: the newest session of the project, as before.
test('no payload: the newest session', () => assert.equal(stop(project), 'parallel'));
test('no payload, in a subfolder: the newest session of the project', () => assert.equal(stop(ownSub), 'parallel'));
test('the transcript of another host is not read', () => {
  const rollout = join(TMP, 'rollout-2026-12-31T00-00-00-mine.jsonl');
  writeFileSync(rollout, '{"type":"session_meta","payload":{"id":"mine"}}\n');
  assert.equal(stop(project, event('mine', rollout)), 'parallel');
});

// Set by the user: they win over the event.
test('TRACK_SESSION wins', () => assert.equal(stop(project, event('mine', mine), { TRACK_SESSION: elsewhere }), 'elsewhere'));
test('TRACK_CWD wins', () => assert.equal(stop(project, event('mine', mine), { TRACK_CWD: ownSub }), 'old'));

if (process.platform !== 'win32') {
  const storeCwd = (cwd, extra) => {
    rmSync(MARK, { force: true });
    stop(cwd, event('mine', mine, cwd), { TRACK_DRY_RUN: '', RUFLO_PLUGIN_SKIP_LOCAL_CLI: '1', PATH: `${bin}${delimiter}${process.env.PATH}`, ...extra });
    return readFileSync(MARK, 'utf-8').trim();
  };
  test('the record goes to the store of the project root, not of the subfolder', () => assert.equal(storeCwd(sub), project));
  test('a relative or missing CLAUDE_PROJECT_DIR is ignored', () => {
    for (const dir of ['..', join(TMP, 'gone')]) assert.equal(storeCwd(sub, { CLAUDE_PROJECT_DIR: dir }), sub);
  });
}

rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
