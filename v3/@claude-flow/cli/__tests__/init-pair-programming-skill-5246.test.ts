import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractInvocations, findUnknown, loadCommandTree } from '../../../../scripts/audit-skill-cli-commands.mjs';

const SKILL = join(fileURLToPath(new URL('..', import.meta.url)), '.claude', 'skills', 'pair-programming', 'SKILL.md');

function readSkill(): string {
  expect(existsSync(SKILL)).toBe(true);
  return readFileSync(SKILL, 'utf8');
}

describe('init-installed pair-programming skill documents only the pair CLI (#5246)', () => {
  it('runs only ruflo CLI commands that exist', async () => {
    const invocations = extractInvocations(readSkill());
    expect(invocations.some((inv) => inv.command === 'pair')).toBe(true);

    const tree = await loadCommandTree();
    expect(findUnknown(tree, SKILL, invocations)).toEqual([]);
  }, 120_000);

  it('does not describe a config file, profiles or environment variables the CLI never reads', () => {
    const skill = readSkill();
    expect(skill).not.toContain('pair-config.json');
    expect(skill).not.toContain('CLAUDE_PAIR_');
    expect(skill).not.toContain('"profiles"');
    expect(skill).not.toContain('--profile refactoring');
    expect(skill).toContain('.claude-flow/sessions/pair/current.json');
  });
});
