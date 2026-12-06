/** Regression coverage for issue #5176 (generated helpers).
 *
 * 1. pre-bash let a home-wide delete through: rm -rf ~, ~/, $HOME, "${HOME}"/*.
 * 2. statusline ran bare sqlite3/sh/npx found in the project, quoted `sh -c` for
 *    a shell cmd.exe does not speak, and threw on a string total_cost_usd.
 * 3. post-edit dedup keyed on session_id dropped every edit after the first, and
 *    "Updated error handling" counted as a failed edit.
 * 4. intelligence.cjs overwrote a corrupt store and truncated pending insights
 *    in place; session.cjs threw on a corrupt or partial current.json, ignored
 *    CLAUDE_PROJECT_DIR and dispatched its CLI on require().
 * 5. auto-commit.sh pushed by default, staged untracked files and carried a
 *    hardcoded Co-Authored-By trailer.
 *
 * Every helper runs as a real child process in a temporary project; every
 * command string below is inert stdin JSON data. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  generateCrossPlatformSessionManager, generateHookHandler, generateIntelligenceStub, generateSessionManager, isToolFailure,
} from '../src/init/helpers-generator';
import { dangerousCommandVerdict } from '../../../../plugins/ruflo-mods/hooks/guard/dangerous-command';

const REPO = path.resolve(__dirname, '../../../..');
const CLI_HELPERS = path.resolve(__dirname, '../.claude/helpers');
const ROOT_HELPERS = path.join(REPO, '.claude/helpers');
const HELPER_DIRS = [CLI_HELPERS, ROOT_HELPERS];
const rel = (p: string) => path.relative(REPO, p);

let scratch: string;
let fallback: string;
beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), 'ruflo-5176-'));
  fallback = path.join(scratch, 'fallback-hook-handler.cjs');
  writeFileSync(fallback, generateHookHandler());
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function project(name: string): string {
  const dir = path.join(scratch, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function run(file: string, args: string[], opts: { cwd: string; input?: string; env?: Record<string, string> }) {
  return spawnSync(process.execPath, [file, ...args], {
    cwd: opts.cwd, input: opts.input ?? '', encoding: 'utf8', timeout: 15_000,
    env: {
      PATH: process.env.PATH ?? '', HOME: opts.cwd, CI: '1', RUFLO_MODS_OWNS: '',
      CLAUDE_PROJECT_DIR: opts.cwd, ...opts.env,
    },
  });
}

describe('pre-bash refuses a home-wide delete — mod, shipped helpers and fallback agree (#5176)', () => {
  const cases: Array<[string, boolean]> = [
    ['rm -rf ~', true],
    ['rm -rf ~/', true],
    ['rm -rf ~/*', true],
    ['rm -rf ~/..', true],
    ['rm -rf ~root', true],
    ['rm -rf $HOME', true],
    ['rm -rf $HOME/', true],
    ['rm -rf ${HOME}', true],
    ['rm -rf "$HOME"/*', true],
    ['rm -rf "${HOME}"/*', true],
    ['cd /tmp && rm -fr -- ~', true],
    ['rm -rf ~/build', false],
    ['rm -rf $HOME/projects/app/node_modules', false],
    ['rm -rf ${HOME}/.cache/tmp', false],
    ['rm -rf $HOMEDIR', false],
    ['rm ~/notes.txt', false],
    ['ls -la ~', false],
  ];
  const hook = (helper: string, command: string) => run(helper, ['pre-bash'], {
    cwd: project('pre-bash'), input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
  });
  it.each(cases)('%j: denied=%s', (command, denied) => {
    expect(dangerousCommandVerdict('Bash', { command })?.decision === 'deny').toBe(denied);
    for (const helper of [...HELPER_DIRS.map((d) => path.join(d, 'hook-handler.cjs')), fallback]) {
      const r = hook(helper, command);
      expect(r.error, helper).toBeUndefined();
      expect(r.status, `${helper}: ${r.stderr}`).toBe(denied ? 2 : 0);
    }
  });
});

describe('statusline does not run project binaries and survives odd input (#5176)', () => {
  const posixOnly = process.platform === 'win32' ? it.skip : it;

  posixOnly.each(HELPER_DIRS.map((d) => [rel(d), d]))('%s: sh/sqlite3/npx in the project never run', (_n, dir) => {
    const proj = project(`statusline-${path.basename(path.dirname(path.dirname(dir)))}-${Math.random().toString(36).slice(2, 6)}`);
    const marker = path.join(proj, 'planted-binary-ran');
    const bin = path.join(proj, 'bin');
    mkdirSync(bin);
    for (const name of ['sh', 'sqlite3', 'npx', 'git']) {
      writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${name} >> "${marker}"\n`);
      chmodSync(path.join(bin, name), 0o755);
    }
    mkdirSync(path.join(proj, '.swarm'));
    writeFileSync(path.join(proj, '.swarm', 'memory.db'), '');
    execFileSync('git', ['init', '-q', '-b', 'issue-5176-branch'], { cwd: proj });
    // An npx outside the project, which must be the one chosen: it exits 1, so no real npx runs either.
    const outside = mkdtempSync(path.join(scratch, 'outside-bin-'));
    const outsideMarker = path.join(outside, 'outside-npx-ran');
    writeFileSync(path.join(outside, 'npx'), `#!/bin/sh\necho npx >> "${outsideMarker}"\nexit 1\n`);
    chmodSync(path.join(outside, 'npx'), 0o755);
    // An absolute PATH entry inside the project and relative ones ("." and "bin") all point at the planted binaries.
    const r = run(path.join(dir, 'statusline.cjs'), [], {
      cwd: proj, input: JSON.stringify({ cost: { total_cost_usd: '1.5' } }),
      env: { PATH: [bin, '.', 'bin', outside, process.env.PATH ?? ''].join(path.delimiter), NO_COLOR: '1' },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(marker), existsSync(marker) ? readFileSync(marker, 'utf8') : '').toBe(false);
    // Whether npx runs at all depends on the copy and its tmp caches; the property under test is that
    // nothing planted in the project ran (above). If npx did run, it was the one outside the project.
    if (existsSync(outsideMarker)) expect(readFileSync(outsideMarker, 'utf8')).toContain('npx');
    // sh -c receives the script as one argument, so the branch still renders.
    expect(r.stdout).toContain('issue-5176-branch');
    // A numeric string cost is shown, not thrown on.
    expect(r.stdout).toContain('1.50');
  });

  it.each(HELPER_DIRS.map((d) => [rel(d), d]))('%s: a non-numeric cost does not blank the line', (_n, dir) => {
    const proj = project(`statusline-cost-${Math.random().toString(36).slice(2, 6)}`);
    for (const cost of ['abc', '{}', 'NaN']) {
      const r = run(path.join(dir, 'statusline.cjs'), [], {
        cwd: proj, input: JSON.stringify({ cost: { total_cost_usd: cost === '{}' ? {} : cost } }),
        env: { PATH: '/nonexistent', NO_COLOR: '1' },
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/RuFlo/);
    }
  });
});

describe('post-edit records every edit and reads failures conservatively (#5176)', () => {
  it.each(HELPER_DIRS.map((d) => [rel(d), d]))('%s', (_n, dir) => {
    const proj = project(`post-edit-${Math.random().toString(36).slice(2, 6)}`);
    const dedup = path.join(proj, 'dedup');
    const env = { RUFLO_HOOK_DEDUP_DIR: dedup };
    const edit = (file: string, extra: Record<string, unknown> = {}) => run(path.join(dir, 'hook-handler.cjs'), ['post-edit'], {
      cwd: proj, env,
      input: JSON.stringify({ session_id: 'sess-1', tool_name: 'Edit', tool_input: { file_path: file }, ...extra }),
    });
    // Same session, no tool_use_id: each edit is its own event.
    expect(edit('a.ts').stdout).toContain('[OK] Edit recorded');
    expect(edit('b.ts').stdout).toContain('[OK] Edit recorded');
    // A delivered-twice event (same tool_use_id) is still deduplicated.
    expect(edit('c.ts', { tool_use_id: 'tu-1' }).stdout).toContain('Edit recorded');
    expect(edit('c.ts', { tool_use_id: 'tu-1' }).stdout).not.toContain('Edit recorded');
    // A success that mentions an error is a success; a leading error is a failure.
    expect(edit('d.ts', { tool_response: 'Updated error handling in d.ts' }).stdout).toContain('[OK] Edit recorded');
    expect(edit('e.ts', { tool_response: 'Error: String to replace not found' }).stdout).toContain('[LEARN] Edit FAILURE recorded');
    expect(edit('f.ts', { tool_response: '<tool_use_error>File has not been read yet</tool_use_error>' }).stdout)
      .toContain('[LEARN] Edit FAILURE recorded');
  });

  it('isToolFailure (the generated fallback predicate) agrees', () => {
    expect(isToolFailure({ tool_response: 'Updated error handling' })).toBe(false);
    expect(isToolFailure({ tool_response: 'Removed the failed retry path' })).toBe(false);
    expect(isToolFailure({ tool_response: 'Error: boom' })).toBe(true);
    expect(isToolFailure({ tool_response: '<tool_use_error>nope</tool_use_error>' })).toBe(true);
    expect(isToolFailure({ tool_response: 'cat: x: No such file or directory' })).toBe(true);
  });
});

describe('intelligence.cjs keeps a corrupt store and claims pending insights (#5176)', () => {
  it.each(HELPER_DIRS.map((d) => [rel(d), d]))('%s', (_n, dir) => {
    const proj = project(`intel-${Math.random().toString(36).slice(2, 6)}`);
    const data = path.join(proj, '.claude-flow', 'data');
    mkdirSync(data, { recursive: true });
    const store = path.join(data, 'auto-memory-store.json');
    const corrupt = '[{"id":"keep-me", "content": "half-written';
    writeFileSync(store, corrupt);
    const lines = Array.from({ length: 4 }, (_, i) => JSON.stringify({ type: 'edit', file: 'hot.ts', n: i }));
    writeFileSync(path.join(data, 'pending-insights.jsonl'), lines.join('\n') + '\n');
    const script = path.join(proj, 'drive.cjs');
    writeFileSync(script, `const i = require(${JSON.stringify(path.join(dir, 'intelligence.cjs'))});
      i.consolidate();
      require('fs').writeFileSync(${JSON.stringify(store)}, JSON.stringify([{ id: 'x', content: 'y', namespace: 'n' }]));
      i.consolidate();`);
    const r = run(script, [], { cwd: proj });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(store + '.corrupt', 'utf8')).toBe(corrupt);
    // The pending log was claimed and consumed; no claimed copy or temp file is left behind.
    expect(readdirSync(data).filter((f) => f.endsWith('.claimed') || f.endsWith('.tmp'))).toEqual([]);
    expect(existsSync(path.join(data, 'pending-insights.jsonl'))).toBe(false);
  });
});

describe('session.cjs survives bad sessions, uses CLAUDE_PROJECT_DIR and is inert on require (#5176)', () => {
  const variants: Array<[string, () => string]> = [
    ['cli shipped', () => path.join(CLI_HELPERS, 'session.cjs')],
    ['root shipped', () => path.join(ROOT_HELPERS, 'session.cjs')],
    ['generated', () => { const f = path.join(scratch, 'gen-session.cjs'); writeFileSync(f, generateSessionManager()); return f; }],
    ['generated cross-platform', () => {
      const f = path.join(scratch, 'gen-xsession.cjs'); writeFileSync(f, generateCrossPlatformSessionManager()); return f;
    }],
  ];
  it.each(variants)('%s', (_n, make) => {
    const helper = make();
    const proj = project(`session-${Math.random().toString(36).slice(2, 6)}`);
    const sub = path.join(proj, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    const sessions = path.join(proj, '.claude-flow', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const current = path.join(sessions, 'current.json');
    const session = (cmd: string) => run(helper, [cmd], { cwd: sub, env: { CLAUDE_PROJECT_DIR: proj } });

    // CLAUDE_PROJECT_DIR, not the cwd, picks the session directory.
    expect(session('start').status).toBe(0);
    expect(existsSync(current)).toBe(true);
    expect(existsSync(path.join(sub, '.claude-flow'))).toBe(false);

    // A partial session: no metrics, no startedAt.
    writeFileSync(current, JSON.stringify({ id: 'session-1' }));
    for (const cmd of ['status', 'metric']) expect(session(cmd).status, cmd).toBe(0);
    const ended = session('end');
    expect(ended.status, ended.stderr).toBe(0);
    expect(ended.stdout).not.toContain('NaN');

    // A corrupt session is set aside, not thrown on.
    writeFileSync(current, '{"id": "session-2", "metr');
    for (const cmd of ['status', 'metric']) expect(session(cmd).status, cmd).toBe(0);
    const r = session('end');
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(current + '.corrupt', 'utf8')).toBe('{"id": "session-2", "metr');

    // require() runs nothing: no usage text, no session started.
    rmSync(current, { force: true });
    const loader = path.join(proj, 'load.cjs');
    writeFileSync(loader, `require(${JSON.stringify(helper)});`);
    const loaded = run(loader, ['start'], { cwd: proj });
    expect(loaded.status, loaded.stderr).toBe(0);
    expect(loaded.stdout).toBe('');
    expect(existsSync(current)).toBe(false);
  });
});

describe('auto-commit.sh is local and tracked-only by default (#5176)', () => {
  const posixOnly = process.platform === 'win32' ? it.skip : it;
  posixOnly.each(HELPER_DIRS.map((d) => [rel(d), d]))('%s', (_n, dir) => {
    const proj = project(`auto-commit-${Math.random().toString(36).slice(2, 6)}`);
    const remote = project(`auto-commit-remote-${Math.random().toString(36).slice(2, 6)}`);
    const gitEnv = {
      ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const git = (args: string[], cwd = proj) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
    git(['init', '-q', '--bare'], remote);
    git(['init', '-q', '-b', 'main']);
    git(['remote', 'add', 'origin', remote]);
    writeFileSync(path.join(proj, 'tracked.txt'), 'one\n');
    git(['add', 'tracked.txt']);
    git(['commit', '-q', '-m', 'init']);
    writeFileSync(path.join(proj, 'tracked.txt'), 'two\n');
    writeFileSync(path.join(proj, '.env'), 'SECRET=not-a-real-secret\n');

    const r = spawnSync('bash', [path.join(dir, 'auto-commit.sh'), 'batch', 'checkpoint: test'], {
      cwd: proj, env: { ...gitEnv, AUTO_PUSH: '' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(git(['show', '--name-only', '--format=', 'HEAD'])).toBe('tracked.txt');
    expect(git(['status', '--porcelain'])).toBe('?? .env');
    expect(git(['log', '-1', '--format=%B'])).not.toMatch(/Co-Authored-By/i);
    // Nothing was pushed.
    expect(git(['for-each-ref'], remote)).toBe('');

    // file mode still commits a new file it is given by name, and only that file.
    writeFileSync(path.join(proj, 'new.txt'), 'new\n');
    const f = spawnSync('bash', [path.join(dir, 'auto-commit.sh'), 'file', 'new.txt'], {
      cwd: proj, env: { ...gitEnv, AUTO_PUSH: '' }, encoding: 'utf8', timeout: 15_000,
    });
    expect(f.status, f.stdout + f.stderr).toBe(0);
    expect(git(['show', '--name-only', '--format=', 'HEAD'])).toBe('new.txt');
    expect(git(['status', '--porcelain'])).toBe('?? .env');
  });
});

describe('the generated intelligence stub keeps a corrupt store and claims pending insights (#5176)', () => {
  it('backs up once, writes atomically and consumes the pending log by rename', () => {
    const proj = project(`intel-stub-${Math.random().toString(36).slice(2, 6)}`);
    const stub = path.join(proj, 'intelligence-stub.cjs');
    writeFileSync(stub, generateIntelligenceStub());
    const data = path.join(proj, '.claude-flow', 'data');
    mkdirSync(data, { recursive: true });
    const sessions = path.join(proj, '.claude-flow', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const current = path.join(sessions, 'current.json');
    writeFileSync(current, '{"context": {"a": 1');
    writeFileSync(path.join(data, 'pending-insights.jsonl'), '{"type":"edit"}\n{"type":"edit"}\n');
    const script = path.join(proj, 'drive.cjs');
    writeFileSync(script, `const i = require(${JSON.stringify(stub)});
      const r = i.consolidate();
      if (r.entries !== 2) throw new Error('expected 2 pending entries, got ' + r.entries);`);
    const r = run(script, [], { cwd: proj });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(path.join(data, 'pending-insights.jsonl'))).toBe(false);
    expect(readdirSync(data).filter((f) => f.endsWith('.claimed') || f.endsWith('.tmp'))).toEqual([]);
  });
});
