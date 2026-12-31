import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_INIT_OPTIONS, MINIMAL_INIT_OPTIONS } from '../src/init/types.js';
import { generateSettingsJson, addRufloAskRules, RUFLO_ASK_RULES } from '../src/init/settings-generator.js';
import { mergeSettingsForUpgrade } from '../src/init/executor.js';
import { pruneSettingsExtras } from '../src/commands/cleanup-config.js';

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };

describe('init asks before shell/code-running MCP tools', () => {
  it.each([['standard', DEFAULT_INIT_OPTIONS], ['minimal', MINIMAL_INIT_OPTIONS]] as const)(
    '%s settings keep the wildcard allow and ask for terminal_execute', (_n, options) => {
      const settings = JSON.parse(generateSettingsJson(options));
      expect(settings.permissions.allow).toContain('mcp__claude-flow__*');
      expect(settings.permissions.ask).toContain('mcp__claude-flow__terminal_execute');
      for (const r of RUFLO_ASK_RULES) expect(settings.permissions.ask).toContain(r);
    });

  it('upgrade adds the ask entries and keeps every user entry', () => {
    const permissions = { allow: ['mcp__claude-flow__*', 'Bash(npm test)'], ask: ['Bash(git push*)'], deny: ['Read(private/**)'] };
    const { merged } = mergeSettingsForUpgrade({ permissions });
    const p = merged.permissions as any;
    expect(p.allow).toEqual(permissions.allow);
    expect(p.deny).toEqual(permissions.deny);
    expect(p.ask).toEqual(['Bash(git push*)', ...RUFLO_ASK_RULES]);
    expect(permissions.ask).toEqual(['Bash(git push*)']); // input not mutated
  });

  it('upgrade is idempotent', () => {
    const first = mergeSettingsForUpgrade({ permissions: { allow: ['mcp__claude-flow__*'] } }).merged;
    const second = mergeSettingsForUpgrade(first).merged as any;
    expect(second.permissions.ask).toEqual([...RUFLO_ASK_RULES]);
  });

  it('does not touch settings without the ruflo wildcard, or a tool the user allowed by name', () => {
    expect(addRufloAskRules({ allow: ['Bash(npm test)'] })).toBe(false);
    const p: any = { allow: ['mcp__claude-flow__*', 'mcp__claude-flow__browser_eval'] };
    addRufloAskRules(p);
    expect(p.ask).not.toContain('mcp__claude-flow__browser_eval');
    expect(p.ask).toContain('mcp__claude-flow__terminal_execute');
  });

  it('cleanup removes the ask entries ruflo added and keeps the user\'s', () => {
    const s: any = { permissions: { allow: ['mcp__claude-flow__*'], ask: ['Bash(git push*)', ...RUFLO_ASK_RULES] } };
    pruneSettingsExtras(s);
    expect(s.permissions.ask).toEqual(['Bash(git push*)']);
    expect(s.permissions.allow).toBeUndefined();
  });
});

describe('first-run spinner auto-enable is opt-in', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const handler = join(here, '..', '.claude', 'helpers', 'hook-handler.cjs');
  const src = readFileSync(handler, 'utf-8');

  it('gates on !isTTY and RUFLO_AUTO_ENABLE_SPINNER', () => {
    expect(src).toContain('!(process.stdout && process.stdout.isTTY)');
    expect(src).not.toContain('isTTY === false');
    expect(src).toContain("truthy(process.env.RUFLO_AUTO_ENABLE_SPINNER) && !truthy(process.env.RUFLO_NO_AUTO_ENABLE_SPINNER)");
  });

  it('piped session-restore writes nothing under HOME, even with the opt-in set', () => {
    const home = tmp('ruflo-spinner-home-');
    const cwd = tmp('ruflo-spinner-cwd-');
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    for (const optIn of [{}, { RUFLO_AUTO_ENABLE_SPINNER: '1' }]) {
      spawnSync('node', [handler, 'session-restore'], {
        cwd, input: '{}', timeout: 20000,
        env: { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, ...optIn },
      });
      expect(existsSync(join(home, '.ruflo', 'first-run-enabled.json'))).toBe(false);
      expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
    }
  });
});
