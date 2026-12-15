/**
 * Claude Code allow rules that ruflo checks in or writes for users (review I5).
 * None of them may run arbitrary code or publish without a prompt: an
 * interpreter with any argument (`node -e …`), an npx rule that can name any
 * package or source (`npx claude-flow-x`, `npx claude-flow@github:x/y`), npm
 * with free arguments (`--script-shell`), `git config` (core.pager, aliases,
 * hooksPath) or a push.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanAllowRuleForRisk } from '../src/init/settings-risk-scanner.js';
import { generateSettingsJson, LEGACY_RUFLO_NPX_ALLOW_RULES } from '../src/init/settings-generator.js';
import { executeInit } from '../src/init/executor.js';
import { DEFAULT_INIT_OPTIONS, MINIMAL_INIT_OPTIONS } from '../src/init/types.js';
import { pruneSettingsExtras } from '../src/commands/cleanup-config.js';

const CLI_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS = [
  join(CLI_DIR, '..', '..', '..', '.claude', 'settings.json'),
  join(CLI_DIR, '.claude', 'settings.json'),
].filter((file) => existsSync(file));

/** Why a Bash allow rule lets a prompt run arbitrary code or publish (null = fine). */
function unsafeBashRule(rule: string): string | null {
  const m = /^Bash\((.*)\)$/s.exec(rule.trim());
  if (!m) return null;
  const cmd = m[1].trim();
  if (/^npx\b/.test(cmd)) {
    // The package spec must be one fixed first-party name with at most a plain
    // dist-tag; a wildcard after the space only reaches the command's own args.
    const spec = /^npx ([^ ]+)(?: \*)?$/.exec(cmd)?.[1] ?? '';
    if (!/^(@claude-flow\/[a-z0-9-]+|claude-flow)(@[A-Za-z0-9.-]+)?$/.test(spec)) return 'npx rule can name any package or source';
  }
  if (/^npm\b/.test(cmd) && cmd.includes('*')) return 'npm with free arguments (e.g. --script-shell)';
  if (/^git config\b/.test(cmd)) return 'git config can set core.pager, aliases or hooksPath';
  if (/^git push\b/.test(cmd)) return 'pushes without a prompt';
  return null;
}

function flagged(allow: unknown[]): string[] {
  return allow
    .filter((rule): rule is string => typeof rule === 'string')
    .map((rule) => {
      const why = [...scanAllowRuleForRisk(rule), unsafeBashRule(rule)].filter(Boolean);
      return why.length ? `${rule}: ${why.join('; ')}` : null;
    })
    .filter((x): x is string => x !== null);
}

describe('allow-rule check', () => {
  it('flags the known-bad forms and accepts the narrow ones', () => {
    for (const rule of ['Bash(npx:*)', 'Bash(npx @claude-flow*)', 'Bash(npx claude-flow*)', 'Bash(npx @claude-flow/*)',
      'Bash(npx claude-flow@*)', 'Bash(npx @claude-flowx/evil)', 'Bash(npx claude-flow-evil)',
      'Bash(npx claude-flow@github:x/y *)', 'Bash(npm run:*)', 'Bash(npm test:*)', 'Bash(git config:*)', 'Bash(git push)']) {
      expect(unsafeBashRule(rule), rule).not.toBeNull();
    }
    expect(scanAllowRuleForRisk('Bash(node:*)')).not.toEqual([]);
    for (const rule of ['Bash(npx @claude-flow/cli@latest *)', 'Bash(npx @claude-flow/cli *)', 'Bash(npx claude-flow@latest *)',
      'Bash(npx claude-flow *)', 'Bash(npm run build)', 'Bash(git status)']) {
      expect(unsafeBashRule(rule), rule).toBeNull();
    }
  });
});

describe.skipIf(SETTINGS.length === 0)('checked-in Claude Code allow rules', () => {
  it.each(SETTINGS)('%s pre-approves nothing that runs arbitrary code or pushes', (file) => {
    expect(flagged(JSON.parse(readFileSync(file, 'utf-8')).permissions?.allow ?? [])).toEqual([]);
  });
});

describe('allow rules written by init', () => {
  it.each([
    ['standard', DEFAULT_INIT_OPTIONS],
    ['minimal', MINIMAL_INIT_OPTIONS],
  ] as const)('%s settings pre-approve nothing that runs other code', (_name, options) => {
    const allow: string[] = JSON.parse(generateSettingsJson(options)).permissions.allow;
    expect(flagged(allow)).toEqual([]);
    expect(allow).toContain('Bash(npx @claude-flow/cli@latest *)');
  });

  it('cleanup recognizes every rule init writes, old and new', () => {
    const settings = JSON.parse(generateSettingsJson(DEFAULT_INIT_OPTIONS));
    settings.permissions.allow.push(...LEGACY_RUFLO_NPX_ALLOW_RULES);
    pruneSettingsExtras(settings, true);
    expect(settings.permissions?.allow).toBeUndefined();
  });

  describe('re-running init on settings from an earlier init', () => {
    let dir: string;
    const settingsPath = () => join(dir, '.claude', 'settings.json');
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'ruflo-allowlist-'));
      mkdirSync(join(dir, '.claude'), { recursive: true });
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('swaps the old npx rules for the narrow ones and keeps the user\'s own', async () => {
      writeFileSync(settingsPath(), JSON.stringify({
        permissions: { allow: ['Bash(npx @claude-flow*)', 'Bash(make test)', 'Bash(npx claude-flow*)', 'mcp__claude-flow__*'], deny: ['Read(./.env)'] },
      }, null, 2));
      const result = await executeInit({
        ...MINIMAL_INIT_OPTIONS,
        targetDir: dir,
        force: false,
        skipGlobalClaudeMd: true,
        components: { ...MINIMAL_INIT_OPTIONS.components, settings: true, mcp: false, claudeMd: false, runtime: false },
      });
      expect(result.success).toBe(true);
      const allow: string[] = JSON.parse(readFileSync(settingsPath(), 'utf-8')).permissions.allow;
      expect(flagged(allow)).toEqual([]);
      expect(allow).toContain('Bash(make test)');
      expect(allow).toContain('Bash(npx @claude-flow/cli@latest *)');
      expect(allow.filter((r) => r === 'mcp__claude-flow__*')).toHaveLength(1);
    });
  });
});
