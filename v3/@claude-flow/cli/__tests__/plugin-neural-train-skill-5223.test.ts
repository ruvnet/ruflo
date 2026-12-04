import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractInvocations, findUnknown, loadCommandTree } from '../../../../scripts/audit-skill-cli-commands.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const NEURAL_TRAIN_SKILL = join(REPO_ROOT, 'plugins', 'ruflo-intelligence', 'skills', 'neural-train', 'SKILL.md');

describe('ruflo-intelligence neural-train skill uses shipped CLI commands (#5223)', () => {
  it('runs only registered ruflo CLI commands', async () => {
    expect(existsSync(NEURAL_TRAIN_SKILL)).toBe(true);
    const invocations = extractInvocations(readFileSync(NEURAL_TRAIN_SKILL, 'utf8'));
    expect(invocations.length).toBeGreaterThan(0);

    const tree = await loadCommandTree();
    expect(findUnknown(tree, NEURAL_TRAIN_SKILL, invocations)).toEqual([]);
  }, 120_000);
});
