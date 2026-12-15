/**
 * The Claude Code settings checked into this repository pre-approve Bash
 * commands for everyone who opens it (review I5). None of those rules may
 * run arbitrary code or publish without a prompt: an interpreter with any
 * argument (`node -e …`), any npx package, npm with free arguments
 * (`--script-shell`), `git config` (core.pager, aliases, hooksPath) or a push.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanAllowRuleForRisk } from '../src/init/settings-risk-scanner.js';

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
  if (/^npx\b/.test(cmd) && !/^npx (@claude-flow\/|claude-flow[@ ])/.test(cmd)) return 'runs any npx package';
  if (/^npm\b/.test(cmd) && cmd.includes('*')) return 'npm with free arguments (e.g. --script-shell)';
  if (/^git config\b/.test(cmd)) return 'git config can set core.pager, aliases or hooksPath';
  if (/^git push\b/.test(cmd)) return 'pushes without a prompt';
  return null;
}

describe.skipIf(SETTINGS.length === 0)('checked-in Claude Code allow rules', () => {
  it.each(SETTINGS)('%s pre-approves nothing that runs arbitrary code or pushes', (file) => {
    const allow: string[] = JSON.parse(readFileSync(file, 'utf-8')).permissions?.allow ?? [];
    const flagged = allow
      .map((rule) => {
        const why = [...scanAllowRuleForRisk(rule), unsafeBashRule(rule)].filter(Boolean);
        return why.length ? `${rule}: ${why.join('; ')}` : null;
      })
      .filter(Boolean);
    expect(flagged).toEqual([]);
  });

  it('the rule check itself flags the known-bad forms', () => {
    for (const rule of ['Bash(npx:*)', 'Bash(npx @claude-flowx/evil)', 'Bash(npx claude-flow-evil)', 'Bash(npm run:*)',
      'Bash(npm test:*)', 'Bash(git config:*)', 'Bash(git push)']) {
      expect(unsafeBashRule(rule), rule).not.toBeNull();
    }
    expect(scanAllowRuleForRisk('Bash(node:*)')).not.toEqual([]);
    for (const rule of ['Bash(npx @claude-flow/cli@latest *)', 'Bash(npx claude-flow@latest *)', 'Bash(npm run build)', 'Bash(git status)']) {
      expect(unsafeBashRule(rule), rule).toBeNull();
    }
  });
});
