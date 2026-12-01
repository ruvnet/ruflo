/**
 * Claude Code reads a hook's `timeout` in SECONDS (see helper-commands.ts and
 * #4058). `init` wrote the hook-handler hooks as milliseconds (5000-15000), so a
 * hung hook was only cut off after 83-250 minutes. Fresh settings must use
 * seconds, and an upgrade must convert the millisecond values that earlier
 * versions already wrote into settings.json.
 */
import { describe, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_INIT_OPTIONS } from '../src/init/types.js';
import { generateSettings } from '../src/init/settings-generator.js';
import { mergeSettingsForUpgrade } from '../src/init/executor.js';
import { helperHookCommand } from '../src/init/helper-commands.js';

type Hook = { command: string; timeout?: number };
type Hooks = Record<string, Array<{ matcher?: string; hooks: Hook[] }>>;

const allHooks = (hooks: Hooks): Hook[] =>
  Object.values(hooks).flatMap((groups) => groups.flatMap((group) => group.hooks));

const timeoutOf = (hooks: Hooks, event: string, match: string, matcher?: string): number | undefined =>
  hooks[event]
    .filter((group) => matcher === undefined || group.matcher === matcher)
    .flatMap((group) => group.hooks)
    .find((hook) => hook.command.includes(match))?.timeout;

describe('generated hook timeouts are in seconds', () => {
  it('writes every hook timeout on a seconds scale', () => {
    const settings = generateSettings(DEFAULT_INIT_OPTIONS) as { hooks: Hooks };
    const timeouts = allHooks(settings.hooks).map((hook) => hook.timeout);
    expect(timeouts.length).toBeGreaterThan(0);
    for (const timeout of timeouts) {
      expect(timeout).toBeGreaterThanOrEqual(1);
      expect(timeout).toBeLessThanOrEqual(120);
    }
  });

  it('keeps the intended per-hook budgets', () => {
    const { hooks } = generateSettings(DEFAULT_INIT_OPTIONS) as { hooks: Hooks };
    expect(timeoutOf(hooks, 'PreToolUse', 'pre-bash')).toBe(5);
    expect(timeoutOf(hooks, 'PostToolUse', 'post-edit')).toBe(10);
    expect(timeoutOf(hooks, 'UserPromptSubmit', 'route')).toBe(10);
    expect(timeoutOf(hooks, 'SessionStart', 'session-restore')).toBe(15);
    expect(timeoutOf(hooks, 'SessionEnd', 'session-end')).toBe(10);
    expect(timeoutOf(hooks, 'PreCompact', 'session-end', 'manual')).toBe(5);
    expect(timeoutOf(hooks, 'PreCompact', 'session-end', 'auto')).toBe(6);
    expect(timeoutOf(hooks, 'SubagentStart', 'subagent-start')).toBe(5);
    expect(timeoutOf(hooks, 'SubagentStop', 'subagent-stop')).toBe(5);
  });
});

describe('upgrade converts millisecond hook timeouts written by older versions', () => {
  const handler = 'node "$CLAUDE_PROJECT_DIR"/.claude/helpers/hook-handler.cjs';
  const legacy = {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${handler} pre-bash`, timeout: 5000 }] }],
      PostToolUse: [
        {
          matcher: 'Write|Edit|MultiEdit',
          hooks: [
            { type: 'command', command: `${handler} post-edit`, timeout: 10000 },
            // Another tool's hook: not ours to rewrite.
            { type: 'command', command: 'my-formatter --check', timeout: 3000 },
          ],
        },
      ],
      SessionStart: [
        {
          hooks: [
            { type: 'command', command: `${handler} session-restore`, timeout: 15000 },
            { type: 'command', command: 'node .claude/helpers/auto-memory-hook.mjs import', timeout: 6000 },
          ],
        },
      ],
      SubagentStop: [{ hooks: [{ type: 'command', command: `${handler} post-task`, timeout: 5 }] }],
    },
  };

  it('rewrites ruflo helper hooks to seconds and leaves other hooks alone', () => {
    const { merged } = mergeSettingsForUpgrade(structuredClone(legacy), join(tmpdir(), 'ruflo-hook-timeouts'));
    const hooks = merged.hooks as Hooks;
    expect(timeoutOf(hooks, 'PreToolUse', 'pre-bash')).toBe(5);
    expect(timeoutOf(hooks, 'PostToolUse', 'post-edit')).toBe(10);
    expect(timeoutOf(hooks, 'SessionStart', 'session-restore')).toBe(15);
    expect(timeoutOf(hooks, 'SessionStart', 'auto-memory-hook')).toBe(6);
    // Already in seconds: unchanged.
    expect(timeoutOf(hooks, 'SubagentStop', 'post-task')).toBe(5);
    // Not a ruflo helper: unchanged.
    expect(timeoutOf(hooks, 'PostToolUse', 'my-formatter')).toBe(3000);
  });

  it('adds the missing SubagentStop hook with a seconds timeout', () => {
    const start = helperHookCommand('.claude/helpers/hook-handler.cjs', 'subagent-start', 'project');
    const settings = { hooks: { SubagentStart: [{ hooks: [{ type: 'command', command: start, timeout: 5 }] }] } };
    const { merged } = mergeSettingsForUpgrade(settings, join(tmpdir(), 'ruflo-hook-timeouts'));
    expect(timeoutOf(merged.hooks as Hooks, 'SubagentStop', 'subagent-stop')).toBe(5);
  });

  it('is idempotent', () => {
    const once = mergeSettingsForUpgrade(structuredClone(legacy), join(tmpdir(), 'ruflo-hook-timeouts')).merged;
    const twice = mergeSettingsForUpgrade(structuredClone(once), join(tmpdir(), 'ruflo-hook-timeouts')).merged;
    expect(twice.hooks).toEqual(once.hooks);
  });
});
