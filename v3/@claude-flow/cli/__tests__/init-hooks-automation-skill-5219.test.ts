import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractInvocations, findUnknown, loadCommandTree } from '../../../../scripts/audit-skill-cli-commands.mjs';

const SKILL = join(fileURLToPath(new URL('..', import.meta.url)), '.claude', 'skills', 'hooks-automation', 'SKILL.md');

function readSkill(): string {
  expect(existsSync(SKILL)).toBe(true);
  return readFileSync(SKILL, 'utf8');
}

describe('init-installed hooks-automation skill uses shipped commands (#5219)', () => {
  it('runs only ruflo CLI commands that exist', async () => {
    const invocations = extractInvocations(readSkill());
    expect(invocations.length).toBeGreaterThan(0);

    const tree = await loadCommandTree();
    expect(findUnknown(tree, SKILL, invocations)).toEqual([]);
  }, 120_000);

  it('does not wire a missing command into a settings hook or quality gate', () => {
    const skill = readSkill();
    expect(skill).not.toContain('"matcher": "^Grep$"');
    expect(skill).not.toContain('check-protected');
    expect(skill).not.toContain('TRUTH_SCORE');
    expect(skill).toContain('"deny"');
  });
});
