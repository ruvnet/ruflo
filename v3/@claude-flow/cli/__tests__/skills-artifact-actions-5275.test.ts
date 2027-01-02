import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { relative, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const SKILL_DIRS = [join(REPO_ROOT, '.claude', 'skills'), join(CLI_ROOT, '.claude', 'skills')];
const FIXED_SKILLS = [
  join(REPO_ROOT, '.claude', 'skills', 'verification-quality', 'SKILL.md'),
  join(CLI_ROOT, '.claude', 'skills', 'verification-quality', 'SKILL.md'),
  join(REPO_ROOT, '.claude', 'skills', 'performance-analysis', 'SKILL.md'),
];

function findSkillFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return findSkillFiles(path);
    return entry.isFile() && entry.name === 'SKILL.md' ? [path] : [];
  });
}

describe('skill workflows use supported artifact actions (#5275)', () => {
  it('contains no retired upload or download artifact action references', () => {
    for (const directory of SKILL_DIRS) expect(existsSync(directory), directory).toBe(true);

    const skillFiles = SKILL_DIRS.flatMap(findSkillFiles);
    expect(skillFiles.length).toBeGreaterThanOrEqual(10);

    const retiredAction = /actions\/(?:upload|download)-artifact@v[123]\b/;
    const offenses = skillFiles.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          retiredAction.test(line) ? [`${relative(REPO_ROOT, file)}:${index + 1}: ${line.trim()}`] : [],
        ),
    );

    expect(offenses, offenses.join('\n')).toEqual([]);
  });

  it('uses upload-artifact v4 in the three corrected skills', () => {
    for (const file of FIXED_SKILLS) {
      expect(
        readFileSync(file, 'utf8').includes('actions/upload-artifact@v4'),
        relative(REPO_ROOT, file),
      ).toBe(true);
    }
  });
});
