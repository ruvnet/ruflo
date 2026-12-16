/**
 * Claude Code reads a hook's `timeout` in seconds. Ruflo wrote milliseconds
 * (5000-15000, i.e. 83 minutes to 4 hours), so a hook stuck in synchronous
 * work was never cut off; #4058 fixed only the two auto-memory hooks.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSettings } from '../src/init/settings-generator.js';
import { DEFAULT_INIT_OPTIONS, FULL_INIT_OPTIONS, type InitOptions } from '../src/init/types.js';
import { mergeSettingsForUpgrade } from '../src/init/executor.js';
import { helperHookCommand } from '../src/init/helper-commands.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../../..');
/** Longest timeout any ruflo hook needs, in seconds. */
const MAX_S = 60;

type HookEntry = { type?: string; command?: string; timeout?: number };
type Groups = Record<string, Array<{ matcher?: string; hooks?: HookEntry[] }>>;

function entries(settings: { hooks?: unknown }): Array<{ event: string; hook: HookEntry }> {
  const out: Array<{ event: string; hook: HookEntry }> = [];
  for (const [event, groups] of Object.entries((settings.hooks ?? {}) as Groups)) {
    for (const group of groups) for (const hook of group.hooks ?? []) out.push({ event, hook });
  }
  return out;
}

/** Hooks whose timeout is not a whole number of seconds between 1 and MAX_S. */
function notInSeconds(settings: { hooks?: unknown }): string[] {
  return entries(settings)
    .filter(({ hook }) => hook.timeout !== undefined
      && !(Number.isInteger(hook.timeout) && hook.timeout >= 1 && hook.timeout <= MAX_S))
    .map(({ event, hook }) => `${event} ${hook.timeout} ${hook.command}`);
}

const withHookTimeout = (timeout: number): InitOptions =>
  ({ ...DEFAULT_INIT_OPTIONS, hooks: { ...DEFAULT_INIT_OPTIONS.hooks, timeout } });

const preBash = (settings: { hooks?: unknown }) =>
  entries(settings).find(({ event, hook }) => event === 'PreToolUse' && /pre-bash/.test(hook.command ?? ''))?.hook;

describe('generated settings use second-scale hook timeouts', () => {
  for (const [name, options] of [['default', DEFAULT_INIT_OPTIONS], ['full', FULL_INIT_OPTIONS]] as const) {
    it(`${name} init`, () => {
      const settings = generateSettings(options) as { hooks?: unknown };
      expect(entries(settings).length).toBeGreaterThan(0);
      expect(notInSeconds(settings)).toEqual([]);
    });
  }

  it('the pre-bash gate keeps a timeout of a few seconds', () => {
    expect(preBash(generateSettings(DEFAULT_INIT_OPTIONS) as { hooks?: unknown })?.timeout).toBe(5);
  });

  it('hooks.timeout given in milliseconds (its old documented unit) is converted to seconds', () => {
    expect(preBash(generateSettings(withHookTimeout(5000)) as { hooks?: unknown })?.timeout).toBe(5);
    expect(preBash(generateSettings(withHookTimeout(2500)) as { hooks?: unknown })?.timeout).toBe(3);
    expect(preBash(generateSettings(withHookTimeout(7)) as { hooks?: unknown })?.timeout).toBe(7);
  });
});

describe('init hooks --minimal (its own preset in commands/init.ts)', () => {
  it('writes second-scale timeouts', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-hook-timeout-')));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir, RUFLO_DAEMON_AUTOSTART: '0', RUFLO_FUNNEL: '0' };
      const r = spawnSync(process.execPath, [resolve(here, '../bin/cli.js'), 'init', 'hooks', '--minimal'],
        { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
      expect(r.status, r.stderr).toBe(0);
      const settings = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf8'));
      expect(entries(settings).length).toBeGreaterThan(0);
      expect(notInSeconds(settings)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 150_000);
});

describe('checked-in hook configs that ship use seconds', () => {
  for (const file of ['.claude/settings.json', 'v3/@claude-flow/cli/.claude/settings.json', 'plugin/hooks/hooks.json']) {
    it(file, () => {
      const settings = JSON.parse(readFileSync(resolve(repo, file), 'utf8'));
      expect(entries(settings).some(({ hook }) => hook.timeout !== undefined)).toBe(true);
      expect(notInSeconds(settings)).toEqual([]);
    });
  }
});

describe('init upgrade converts millisecond timeouts on ruflo hooks only', () => {
  const hookCmd = (sub: string) => helperHookCommand('.claude/helpers/hook-handler.cjs', sub, 'project');
  const memoryCmd = (sub: string) => helperHookCommand('.claude/helpers/auto-memory-hook.mjs', sub, 'project');
  const existing = () => ({
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: hookCmd('pre-bash'), timeout: 5000 }] }],
      PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: './scripts/my-lint.sh', timeout: 1800 }] }],
      SessionStart: [{ hooks: [
        { type: 'command', command: hookCmd('session-restore'), timeout: 15000 },
        { type: 'command', command: memoryCmd('import'), timeout: 8000 },
      ] }],
      PreCompact: [{ matcher: 'manual', hooks: [{ type: 'command', command: hookCmd('session-end') }] }],
      SubagentStart: [{ hooks: [{ type: 'command', command: hookCmd('subagent-start'), timeout: 5000 }] }],
    },
  });

  it('rewrites ruflo helper hooks, keeps user hooks and missing timeouts as they are', () => {
    const { merged } = mergeSettingsForUpgrade(existing());
    const find = (event: string, command: string) =>
      entries(merged).find(e => e.event === event && e.hook.command === command)?.hook;
    expect(find('PreToolUse', hookCmd('pre-bash'))?.timeout).toBe(5);
    expect(find('SessionStart', hookCmd('session-restore'))?.timeout).toBe(15);
    expect(find('SessionStart', memoryCmd('import'))?.timeout).toBe(8);
    expect(find('SubagentStart', hookCmd('subagent-start'))?.timeout).toBe(5);
    expect(find('PostToolUse', './scripts/my-lint.sh')?.timeout).toBe(1800);
    expect(find('PreCompact', hookCmd('session-end'))).toBeDefined();
    expect(find('PreCompact', hookCmd('session-end'))?.timeout).toBeUndefined();
  });

  it('a SubagentStop hook it adds uses seconds', () => {
    const { merged } = mergeSettingsForUpgrade(existing());
    const stop = entries(merged).filter(e => e.event === 'SubagentStop');
    expect(stop.length).toBe(1);
    expect(stop[0].hook.timeout).toBe(5);
    expect(notInSeconds({ hooks: { SubagentStop: (merged.hooks as Groups).SubagentStop } })).toEqual([]);
  });
});
