#!/usr/bin/env node
/**
 * End-to-end check of `ruflo init --antigravity` against a real Google
 * Antigravity CLI (agy): init a temp workspace, run one headless agy session
 * that runs a shell command and writes a file, and assert the Ruflo hooks
 * fired with agy's real event payloads.
 *
 * The Ruflo CLI is replaced by a recorder (RUFLO_HOOK_CLI_OVERRIDE), so the
 * run checks the host wiring, not the learning backend. Needs a logged-in
 * `agy` and spends one small model turn. Exits 0 with "SKIP" when agy is
 * not installed. The workspace is trusted for this session only (--settings),
 * so the user's agy settings are not changed.
 *
 *   node scripts/e2e-antigravity.mjs [--keep]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'v3/@claude-flow/cli/bin/cli.js');
const keep = process.argv.includes('--keep');
const agy = process.env.AGY_BIN || 'agy';

const version = spawnSync(agy, ['--version'], { encoding: 'utf-8', shell: process.platform === 'win32' });
if (version.status !== 0) {
  console.log('SKIP: agy is not installed (set AGY_BIN to point at it)');
  process.exit(0);
}
console.log(`agy ${version.stdout.trim()}`);

const dir = mkdtempSync(path.join(tmpdir(), 'ruflo-agy-e2e-'));
const ws = path.join(dir, 'ws');
const out = path.join(dir, 'calls.jsonl');
const recorder = path.join(dir, 'recorder.cjs');
writeFileSync(recorder,
  "require('fs').appendFileSync(process.env.RUFLO_E2E_OUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');\n");

const failures = [];
const check = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) failures.push(label); };

try {
  spawnSync('git', ['init', '-q', ws], { stdio: 'ignore' });
  const init = spawnSync(process.execPath, [cli, 'init', '--antigravity'], { cwd: ws, encoding: 'utf-8' });
  check(init.status === 0, 'ruflo init --antigravity exits 0');
  for (const f of ['.agents/hooks.json', '.agents/ruflo/ruflo-hook.cjs', '.agents/rules/ruflo.md', '.agents/skills/swarm-orchestration/SKILL.md']) {
    check(existsSync(path.join(ws, f)), `wrote ${f}`);
  }

  const env = {
    ...process.env,
    RUFLO_E2E_OUT: out,
    RUFLO_HOOK_CLI_OVERRIDE: `"${process.execPath}" "${recorder}"`,
    RUFLO_HOOK_SYNC: '1',
    RUFLO_HOOK_SKIP_NPX: '1',
  };
  delete env.RUFLO_MODS_OWNS;
  const prompt = "Run the shell command 'echo hello' once. Then create a file named notes.txt in the workspace root containing the single word ok. Finally, reply with the exact names of the skills available to you whose names start with swarm-, comma-separated. Do nothing else.";
  const t0 = Date.now();
  const run = spawnSync(agy, ['-p', prompt, '--dangerously-skip-permissions', '--output-format', 'json',
    '--settings', JSON.stringify({ trustedWorkspaces: [ws] })], {
    cwd: ws, env, encoding: 'utf-8', timeout: 300_000, shell: process.platform === 'win32',
  });
  console.log(`agy session: exit ${run.status}, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  check(run.status === 0, 'agy -p exits 0');

  const calls = existsSync(out)
    ? readFileSync(out, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const find = (sub) => calls.find((c) => c.argv[1] === sub);
  const notes = path.join(ws, 'notes.txt');

  const cmd = find('post-command');
  check(!!cmd && cmd.argv.includes('echo hello') && cmd.argv.join(' ').includes('-s true -e 0'),
    'post-command recorded the command and exit code 0');
  const edit = find('post-edit');
  check(!!edit && edit.argv[3] === notes && edit.argv.includes('true'), 'post-edit recorded notes.txt');
  check(!!find('modify-bash'), 'PreToolUse run_command reached modify-bash');
  check(!!find('session-end'), 'Stop reached session-end');
  let reply = '';
  try { const o = JSON.parse(run.stdout); reply = String(o.result ?? o.response ?? ''); } catch { reply = run.stdout || ''; }
  check(reply.includes('swarm-orchestration'), 'agy loaded the skills init copied to .agents/skills');
  check(calls.length > 0 && calls.every((c) => c.cwd === ws), 'every hook ran from the workspace root');
  if (failures.length) {
    console.log('\nrecorded calls:\n' + calls.map((c) => JSON.stringify(c)).join('\n'));
    if (run.stderr) console.log('\nagy stderr (tail):\n' + run.stderr.split('\n').slice(-15).join('\n'));
  }
} finally {
  if (keep) console.log(`kept ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
