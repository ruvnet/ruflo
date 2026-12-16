/**
 * `ruflo init` allows every claude-flow MCP tool (`mcp__claude-flow__*`).
 * That includes terminal_execute, which runs any shell command it is given:
 * with no ask or deny rule for it, it ran without a prompt and outside the
 * pre-bash safety hook (matcher `Bash`) and the `.env` read deny.
 *
 * Generated, merged and upgraded settings now ask before terminal_execute
 * runs and send it through the pre-bash hook; cleanup removes the rule again.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_INIT_OPTIONS, MINIMAL_INIT_OPTIONS } from '../src/init/types.js';
import { generateSettings } from '../src/init/settings-generator.js';
import { executeInit, mergeSettingsForUpgrade } from '../src/init/executor.js';
import { pruneSettingsExtras } from '../src/commands/cleanup-config.js';

const TOOL = 'mcp__claude-flow__terminal_execute';
type Settings = Record<string, any>;

/** Claude Code matches a hook matcher against the whole tool name. */
const preBashMatches = (settings: Settings, toolName: string) =>
  (settings.hooks?.PreToolUse ?? []).some((group: Settings) =>
    new RegExp(`^(?:${group.matcher})$`).test(toolName) &&
    group.hooks?.some((h: Settings) => String(h.command).includes('pre-bash')));

describe('generated settings', () => {
  const settings = generateSettings({ ...DEFAULT_INIT_OPTIONS, targetDir: join(tmpdir(), 'terminal-ask-gen') }) as Settings;

  it('ask before terminal_execute, although every claude-flow tool is allowed', () => {
    expect(settings.permissions.allow).toContain('mcp__claude-flow__*');
    expect(settings.permissions.ask).toContain(TOOL);
  });

  it('run the pre-bash safety hook for terminal_execute as well as Bash', () => {
    expect(preBashMatches(settings, 'Bash')).toBe(true);
    expect(preBashMatches(settings, TOOL)).toBe(true);
    expect(preBashMatches(settings, 'mcp__claude-flow__memory_store')).toBe(false);
  });
});

describe('init into an existing settings.json', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'terminal-ask-init-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds the ask rule along with the allow rules it merges', async () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    const result = await executeInit({
      ...MINIMAL_INIT_OPTIONS,
      targetDir: dir,
      force: false,
      skipGlobalClaudeMd: true,
      components: { ...MINIMAL_INIT_OPTIONS.components, settings: true, mcp: false, claudeMd: false, runtime: false },
    });
    expect(result.success).toBe(true);
    const merged = JSON.parse(readFileSync(join(dir, '.claude', 'settings.json'), 'utf-8'));
    expect(merged.permissions.allow).toContain('mcp__claude-flow__*');
    expect(merged.permissions.ask).toContain(TOOL);
  });
});

describe('init --upgrade', () => {
  it('adds the ask rule to settings that allow every claude-flow tool', () => {
    const { merged } = mergeSettingsForUpgrade({ permissions: { allow: ['mcp__claude-flow__*'] } });
    expect((merged as Settings).permissions.ask).toContain(TOOL);
  });

  it('leaves an explicit choice about terminal_execute alone', () => {
    for (const key of ['allow', 'deny']) {
      const { merged } = mergeSettingsForUpgrade({ permissions: { allow: ['mcp__claude-flow__*'], [key]: [TOOL] } }) as { merged: Settings };
      expect(merged.permissions.ask ?? []).not.toContain(TOOL);
    }
  });
});

describe('cleanup', () => {
  it('removes the ask rule init added', () => {
    const settings: Settings = { permissions: { allow: ['mcp__claude-flow__*'], ask: [TOOL] } };
    const { removed } = pruneSettingsExtras(settings);
    expect(removed).toContain(`permissions.ask ${TOOL}`);
    expect(settings.permissions).toBeUndefined();
  });
});
