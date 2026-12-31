/**
 * `ruflo init --antigravity`: the files it writes for Google's Antigravity CLI
 * (agy), and the hook commands those files run, driven with the event shapes
 * agy 1.5.25 sends (captured from a live session).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANTIGRAVITY_HOOK_SET,
  ANTIGRAVITY_SKILLS,
  antigravityHookCommand,
  antigravityMcpAddArgs,
  executeAntigravityInit,
  mergeAntigravityHooks,
} from '../src/init/antigravity-generator.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const recorder = path.join(repoRoot, 'plugins/ruflo-core/scripts/fixtures/hook-cli-recorder.cjs');

let dir: string;
// realpath: macOS tmpdir is /var/… but process.cwd() reports /private/var/…
beforeEach(() => { dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ruflo-agy-init-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf-8'));

/** Run one hooks.json command the way agy does: through the shell, event on stdin. */
function runHook(command: string, event: unknown, cwd: string, debug = true) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
    RUFLO_HOOK_CLI_OVERRIDE: `"${process.execPath}" "${recorder}"`,
    RUFLO_HOOK_DEBUG_STDOUT: debug ? '1' : undefined,
    RUFLO_HOOK_RECORD_ARGS: '1',
    RUFLO_HOOK_RECORD_CWD: '1',
    RUFLO_HOOK_SKIP_NPX: '1',
    RUFLO_HOOK_DEDUP_DIR: mkdtempSync(path.join(tmpdir(), 'ruflo-agy-dedup-')),
  };
  for (const k of ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PROJECT_DIR', 'PLUGIN_ROOT', 'PLUGIN_DATA', 'RUFLO_MODS_OWNS']) delete env[k];
  if (!debug) delete env.RUFLO_HOOK_DEBUG_STDOUT;
  return spawnSync(command, { shell: true, cwd, input: JSON.stringify(event), encoding: 'utf-8', env, timeout: 30_000 });
}

describe('init --antigravity writes the agy surface', () => {
  it('writes the shim, a ruflo hook set and the rules file', () => {
    const r = executeAntigravityInit({ targetDir: dir });
    expect(r.success).toBe(true);
    expect(existsSync(path.join(dir, '.agents/ruflo/ruflo-hook.cjs'))).toBe(true);
    expect(readFileSync(path.join(dir, '.agents/rules/ruflo.md'), 'utf-8')).toMatch(/^---\ndescription: /);
    const hooks = readJson(path.join(dir, '.agents/hooks.json'));
    expect(Object.keys(hooks)).toEqual([ANTIGRAVITY_HOOK_SET]);
    expect(Object.keys(hooks.ruflo).sort()).toEqual(['PostToolUse', 'PreToolUse', 'Stop']);
    expect(hooks.ruflo.PreToolUse.map((h: { matcher: string }) => h.matcher)[0]).toBe('run_command');
    expect(r.mcp.action).toBe('not-requested');
    expect(r.mcp.command.slice(0, 5)).toEqual(['agy', 'mcp', 'add', 'ruflo', '--']);
  });

  it('ships the same shim as the ruflo-core plugin', () => {
    const template = readFileSync(path.join(here, '../templates/antigravity/ruflo-hook.cjs'), 'utf-8');
    const plugin = readFileSync(path.join(repoRoot, 'plugins/ruflo-core/scripts/ruflo-hook.cjs'), 'utf-8');
    expect(template).toBe(plugin);
  });

  it('keeps other hook sets and replaces only its own', () => {
    mkdirSync(path.join(dir, '.agents'), { recursive: true });
    writeFileSync(path.join(dir, '.agents/hooks.json'), JSON.stringify({ mine: { Stop: [] }, ruflo: { Stop: 'old' } }));
    executeAntigravityInit({ targetDir: dir });
    const hooks = readJson(path.join(dir, '.agents/hooks.json'));
    expect(hooks.mine).toEqual({ Stop: [] });
    expect(hooks.ruflo.Stop).not.toBe('old');
  });

  it('refuses a hooks.json that is not a JSON object, and writes nothing', () => {
    mkdirSync(path.join(dir, '.agents'), { recursive: true });
    writeFileSync(path.join(dir, '.agents/hooks.json'), '[1,2]');
    const r = executeAntigravityInit({ targetDir: dir });
    expect(r.success).toBe(false);
    expect(readFileSync(path.join(dir, '.agents/hooks.json'), 'utf-8')).toBe('[1,2]');
    expect(() => mergeAntigravityHooks('{')).toThrow();
  });

  it('keeps an edited rules file unless --force', () => {
    executeAntigravityInit({ targetDir: dir });
    writeFileSync(path.join(dir, '.agents/rules/ruflo.md'), 'mine');
    const r = executeAntigravityInit({ targetDir: dir });
    expect(readFileSync(path.join(dir, '.agents/rules/ruflo.md'), 'utf-8')).toBe('mine');
    expect(r.filesSkipped.some((f) => f.endsWith('ruflo.md'))).toBe(true);
    executeAntigravityInit({ targetDir: dir, force: true });
    expect(readFileSync(path.join(dir, '.agents/rules/ruflo.md'), 'utf-8')).not.toBe('mine');
  });

  it('dry run writes nothing', () => {
    const r = executeAntigravityInit({ targetDir: dir, dryRun: true, registerMcp: true, skills: false });
    expect(r.filesCreated.length).toBe(3);
    expect(existsSync(path.join(dir, '.agents'))).toBe(false);
    expect(r.mcp.action).toBe('would-register');
  });

  it.skipIf(process.platform === 'win32')('registers MCP through agy when asked, and reports a failure', () => {
    const bin = path.join(dir, 'fake-agy');
    const log = path.join(dir, 'agy-args.json');
    writeFileSync(bin, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\n`);
    chmodSync(bin, 0o755);
    const ok = executeAntigravityInit({ targetDir: dir, registerMcp: true, agyBin: bin });
    expect(ok.mcp.action).toBe('registered');
    expect(readJson(log).slice(0, 4)).toEqual(['mcp', 'add', 'ruflo', '--']);
    const bad = executeAntigravityInit({ targetDir: dir, registerMcp: true, agyBin: path.join(dir, 'missing-agy') });
    expect(bad.mcp.action).toBe('failed');
  });

  it('copies the core skills to .agents/skills, keeping edited ones unless --force', () => {
    const r = executeAntigravityInit({ targetDir: dir });
    for (const name of ANTIGRAVITY_SKILLS) {
      expect(readFileSync(path.join(dir, '.agents/skills', name, 'SKILL.md'), 'utf-8')).toMatch(/^---\nname: /);
    }
    expect(r.filesCreated.filter((f) => f.includes(`${path.sep}skills${path.sep}`))).toHaveLength(ANTIGRAVITY_SKILLS.length);
    const mine = path.join(dir, '.agents/skills', ANTIGRAVITY_SKILLS[0], 'SKILL.md');
    writeFileSync(mine, 'mine');
    executeAntigravityInit({ targetDir: dir });
    expect(readFileSync(mine, 'utf-8')).toBe('mine');
    executeAntigravityInit({ targetDir: dir, force: true });
    expect(readFileSync(mine, 'utf-8')).not.toBe('mine');
    const none = mkdtempSync(path.join(tmpdir(), 'ruflo-agy-noskills-'));
    executeAntigravityInit({ targetDir: none, skills: false });
    expect(existsSync(path.join(none, '.agents/skills'))).toBe(false);
    rmSync(none, { recursive: true, force: true });
  });

  it('the MCP command puts args that start with "-" after the -- separator', () => {
    const args = antigravityMcpAddArgs({ command: 'npx', args: ['-y', 'ruflo@1.2.3', 'mcp', 'start'], source: 'published', version: '1.2.3' });
    expect(args).toEqual(['mcp', 'add', 'ruflo', '--', 'npx', '-y', 'ruflo@1.2.3', 'mcp', 'start']);
  });

  it('rejects hook subcommands that could break out of the command string', () => {
    expect(() => antigravityHookCommand("x';process.exit(1);'")).toThrow();
    expect(() => antigravityHookCommand('session-end', ['a"b'])).toThrow();
  });
});

describe('the written hooks run against agy events', () => {
  const workspaceEvent = (hookEventName: string, toolCall: unknown, extra: Record<string, unknown> = {}) => ({
    conversationId: 'conv-1', hookEventName, toolCall, workspacePaths: [dir], ...extra,
  });

  it('post-command records the command, from the workspace, even when started in a subfolder', () => {
    executeAntigravityInit({ targetDir: dir });
    const hooks = readJson(path.join(dir, '.agents/hooks.json'));
    const cmd = hooks.ruflo.PostToolUse[0].hooks[0].command;
    const sub = path.join(dir, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    const r = runHook(cmd, workspaceEvent('PostToolUse', { id: 'c1', name: 'run_command', args: { CommandLine: 'npm test' } }, {
      error: '', result: 'Command exited with code 0.\n',
    }), sub);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('["hooks","post-command","-c","npm test","-s","true","-e","0"]');
    expect(r.stdout).toContain(`cwd=${dir}`);
  });

  it('post-edit records the written file', () => {
    executeAntigravityInit({ targetDir: dir });
    const hooks = readJson(path.join(dir, '.agents/hooks.json'));
    const file = path.join(dir, 'b.txt');
    const r = runHook(hooks.ruflo.PostToolUse[1].hooks[0].command,
      workspaceEvent('PostToolUse', { id: 'c2', name: 'write_file', args: { Path: file, Content: 'x' } }, { error: '', result: 'Created file.' }), dir);
    expect(r.stdout).toContain(`["hooks","post-edit","-f",${JSON.stringify(file)},"-s","true"]`);
  });

  it('PreToolUse prints nothing (agy reads empty stdout as no objection)', () => {
    executeAntigravityInit({ targetDir: dir });
    const hooks = readJson(path.join(dir, '.agents/hooks.json'));
    const r = runHook(hooks.ruflo.PreToolUse[0].hooks[0].command,
      workspaceEvent('PreToolUse', { id: 'c3', name: 'run_command', args: { CommandLine: 'ls' } }), dir, false);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('a missing shim exits 0 instead of failing the tool call', () => {
    const r = spawnSync(antigravityHookCommand('post-command'), { shell: true, cwd: dir, input: '{}', encoding: 'utf-8' });
    expect(r.status).toBe(0);
  });
});
