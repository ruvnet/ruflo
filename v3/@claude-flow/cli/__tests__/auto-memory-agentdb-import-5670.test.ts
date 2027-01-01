/**
 * Regression for #5670: the SessionStart import filled only the JSON store
 * (no embeddings), so memory_search_unified never found a note until someone
 * ran memory_import_claude by hand. After a successful import the hook now runs
 * that tool through the installed CLI: in the background by default, or in the
 * foreground with RUFLO_AUTO_MEMORY_AGENTDB=sync.
 *
 * Mock-first: the memory package and the CLI are stubs in a temp dir. The stub
 * CLI records how it was called and prints the `mcp exec` output shape.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const packageHook = resolve(here, '../.claude/helpers/auto-memory-hook.mjs');
const dogfoodHook = resolve(here, '../../../../.claude/helpers/auto-memory-hook.mjs');
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const write = (file: string, text: string) => {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const STUB_BRIDGE = `export class AutoMemoryBridge {
  constructor(backend) { this.backend = backend; }
  async importFromAutoMemory() {
    await this.backend.store({ id: 'stub-1', key: 'stub', namespace: 'auto-memory', content: 'x', type: 'semantic', tags: [], metadata: {}, createdAt: 1, updatedAt: 1 });
    return { imported: 1, skipped: 0 };
  }
}
`;

/** Records argv, cwd and the autostart env, then answers like `mcp exec`. */
const stubCli = (exitCode: number) => `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.STUB_CLI_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), autostart: process.env.RUFLO_DAEMON_AUTOSTART }) + '\\n');
if (${exitCode} !== 0) { process.stderr.write('boom'); process.exit(${exitCode}); }
console.log('[OK] Tool executed in 5ms');
console.log('');
console.log('Result:');
console.log(JSON.stringify({ success: true, imported: 2, skipped: 0, namespace: 'claude-memories', skippedSecrets: [] }, null, 2));
`;

function project(source: string, cliExit = 0, name = 'project') {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'ruflo-5670-')));
  tempRoots.push(root);
  const dir = join(root, name);
  const home = join(root, 'home');
  write(join(dir, 'package.json'), JSON.stringify({ name: 'repro-5670', version: '1.0.0' }));
  const hook = join(dir, '.claude', 'helpers', 'auto-memory-hook.mjs');
  write(hook, fs.readFileSync(source, 'utf8'));
  const mem = join(dir, 'node_modules', '@claude-flow', 'memory');
  write(join(mem, 'package.json'), JSON.stringify({ name: '@claude-flow/memory', version: '9.9.9-stub', type: 'module', main: 'dist/index.js', exports: { '.': './dist/index.js' } }));
  write(join(mem, 'dist', 'index.js'), STUB_BRIDGE);
  const cli = join(dir, 'node_modules', '@claude-flow', 'cli');
  write(join(cli, 'package.json'), JSON.stringify({ name: '@claude-flow/cli', version: '9.9.9-stub', type: 'module' }));
  write(join(cli, 'bin', 'cli.js'), stubCli(cliExit));
  // Claude Code keys the notes folder by the project path: every character
  // that is not a letter or digit becomes '-'.
  const key = dir.replace(/[^a-zA-Z0-9]/g, '-');
  const notes = join(home, '.claude', 'projects', key, 'memory');
  write(join(notes, 'fact.md'), '---\nname: fact\n---\nThe deploy runs on Fridays.\n');
  const log = join(root, 'cli-calls.jsonl');
  const marker = join(dir, '.claude-flow', 'data', 'claude-memories-import.json');
  return { root, dir, home, hook, notes, log, marker };
}

function run(p: ReturnType<typeof project>, cmd: string, extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: p.home, USERPROFILE: p.home, CLAUDE_PROJECT_DIR: p.dir, STUB_CLI_LOG: p.log };
  delete env.NODE_PATH;
  delete env.npm_config_prefix;
  env.NPM_CONFIG_PREFIX = join(p.root, 'no-global');
  delete env.RUFLO_AUTO_MEMORY_AGENTDB;
  Object.assign(env, extra);
  const r = spawnSync(process.execPath, [p.hook, cmd], { cwd: p.dir, env, encoding: 'utf8', timeout: 30_000 });
  expect(r.error).toBeUndefined();
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const calls = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

async function waitFor(cond: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return cond();
}

describe.each([['package copy', packageHook], ['dogfood copy', dogfoodHook]])('#5670 SessionStart reaches AgentDB (%s)', (_label, source) => {
  it('the two helper copies are identical', () => {
    expect(fs.readFileSync(packageHook, 'utf8')).toBe(fs.readFileSync(dogfoodHook, 'utf8'));
  });

  it('sync mode runs memory_import_claude for this project and records the notes fingerprint', () => {
    const p = project(source);
    const r = run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: 'sync' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('AgentDB (claude-memories): 2 imported into claude-memories');
    const c = calls(p.log);
    expect(c).toHaveLength(1);
    expect(c[0].argv.slice(0, 4)).toEqual(['mcp', 'exec', '-t', 'memory_import_claude']);
    expect(JSON.parse(c[0].argv[5])).toEqual({ projectPath: p.dir });
    expect(fs.realpathSync(c[0].cwd)).toBe(p.dir);
    expect(c[0].autostart).toBe('0');
    const marker = JSON.parse(fs.readFileSync(p.marker, 'utf8'));
    expect(marker.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(marker.imported).toBe(2);

    // Unchanged notes: no second import.
    const again = run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: 'sync' });
    expect(again.stdout).toContain('AgentDB (claude-memories): up to date');
    expect(calls(p.log)).toHaveLength(1);

    // An edited note triggers the next import.
    fs.writeFileSync(join(p.notes, 'fact.md'), '---\nname: fact\n---\nThe deploy runs on Thursdays now.\n');
    run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: 'sync' });
    expect(calls(p.log)).toHaveLength(2);
  });

  it('default mode starts the import in the background and the hook still exits 0', async () => {
    const p = project(source);
    const r = run(p, 'import');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('importing in the background');
    expect(await waitFor(() => fs.existsSync(p.marker) && !!JSON.parse(fs.readFileSync(p.marker, 'utf8')).fingerprint)).toBe(true);
    expect(calls(p.log)).toHaveLength(1);
    expect(fs.existsSync(join(p.dir, '.claude-flow', 'data', 'claude-memories-import.lock'))).toBe(false);
  });

  it('a failing import leaves the hook exit code alone and is retried next time', () => {
    const p = project(source, 3);
    const r = run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: 'sync' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('memory_import_claude failed');
    expect(JSON.parse(fs.readFileSync(p.marker, 'utf8')).fingerprint).toBeNull();
    run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: 'sync' });
    expect(calls(p.log)).toHaveLength(2);
    // The foreground command reports the failure in its exit code.
    expect(run(p, 'import-agentdb').status).toBe(1);
  });

  it('RUFLO_AUTO_MEMORY_AGENTDB=0 turns it off', () => {
    const p = project(source);
    const r = run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: '0' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('turned off');
    expect(calls(p.log)).toHaveLength(0);
  });

  it('a held lock means another import is running: skip, do not wait', () => {
    const p = project(source);
    write(join(p.dir, '.claude-flow', 'data', 'claude-memories-import.lock'), '');
    const r = run(p, 'import-agentdb');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('another import is running');
    expect(calls(p.log)).toHaveLength(0);
  });

  it('finds the notes of a project whose path holds a dot', () => {
    const p = project(source, 0, 'first.last');
    const r = run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: 'sync' });
    expect(r.stdout).not.toContain('no notes for this project');
    expect(calls(p.log)).toHaveLength(1);
  });

  it('re-embeds only the notes that changed since the last successful import', () => {
    const p = project(source);
    const other = join(p.notes, 'other.md');
    fs.writeFileSync(other, '---\nname: other\n---\nReleases are cut on Mondays.\n');
    run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: 'sync' });
    expect(JSON.parse(calls(p.log)[0].argv[5]).excludeFiles).toBeUndefined();

    fs.writeFileSync(join(p.notes, 'fact.md'), '---\nname: fact\n---\nThe deploy runs on Thursdays now.\n');
    run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: 'sync' });
    expect(JSON.parse(calls(p.log)[1].argv[5])).toEqual({ projectPath: p.dir, excludeFiles: [other] });

    // A forced run imports everything.
    run(p, 'import-agentdb');
    expect(JSON.parse(calls(p.log)[2].argv[5])).toEqual({ projectPath: p.dir });
  });

  it('a marker from an earlier format is not trusted: the notes are imported again', () => {
    const p = project(source);
    run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: 'sync' });
    const marker = JSON.parse(fs.readFileSync(p.marker, 'utf8'));
    delete marker.v;
    fs.writeFileSync(p.marker, JSON.stringify(marker));
    run(p, 'import', { RUFLO_AUTO_MEMORY_AGENTDB: 'sync' });
    const c = calls(p.log);
    expect(c).toHaveLength(2);
    expect(JSON.parse(c[1].argv[5]).excludeFiles).toBeUndefined();
  });

  it('import-all passes allProjects to the tool', () => {
    const p = project(source);
    const r = run(p, 'import-all');
    expect(r.status).toBe(0);
    const c = calls(p.log);
    expect(c).toHaveLength(1);
    expect(JSON.parse(c[0].argv[5])).toEqual({ allProjects: true });
  });
});
