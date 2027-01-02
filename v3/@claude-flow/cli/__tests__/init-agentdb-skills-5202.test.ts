import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKILLS_ROOT = join(CLI_ROOT, '.claude', 'skills');
const SKILLS = ['agentdb-vector-search', 'agentdb-memory-patterns', 'reasoningbank-agentdb'].map(
  (name) => ({
    name,
    file: join(SKILLS_ROOT, name, 'SKILL.md'),
  }),
);

// agentdb is in @claude-flow/cli optionalDependencies; fail loudly if it is missing.
const requireFromCli = createRequire(join(CLI_ROOT, 'package.json'));

function readSkill(file: string): string {
  expect(existsSync(file)).toBe(true);
  const text = readFileSync(file, 'utf8');
  expect(text.length).toBeGreaterThan(0);
  return text;
}

/** Fenced code blocks only: prose names the removed interfaces to warn against them. */
function codeBlocks(text: string): string {
  return [...text.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map((m) => m[1]).join('\n');
}

function importedNames(text: string): string[] {
  const names: string[] = [];
  for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*'agentdb'/g)) {
    for (const raw of m[1].split(',')) {
      const name = raw.trim().split(/\s+as\s+/)[0];
      if (name) names.push(name);
    }
  }
  return names;
}

describe('init-installed AgentDB skills use shipped interfaces (#5202)', () => {
  it('no longer teach the missing ReasoningBank adapter APIs in code', () => {
    for (const { name, file } of SKILLS) {
      const text = readSkill(file);
      const code = codeBlocks(text);
      expect(code.length, `${name} has no code blocks`).toBeGreaterThan(0);
      for (const dead of [
        'createAgentDBAdapter',
        'migrateToAgentDB',
        'insertPattern',
        'retrieveWithReasoning',
      ]) {
        expect(code, `${name} still uses ${dead}`).not.toContain(dead);
      }
      for (const dead of ['quantizationType', 'useMMR', 'synthesizeContext']) {
        expect(text, `${name} still names dead adapter option ${dead}`).not.toContain(dead);
      }
      expect(code, `${name} still uses mock embeddings`).not.toMatch(/model:\s*['"]mock['"]/);
    }
  });

  it('only imports names the installed agentdb package exports', async () => {
    const agentdb = await import(requireFromCli.resolve('agentdb'));
    const exported = new Set(Object.keys(agentdb));
    let total = 0;
    for (const { name, file } of SKILLS) {
      const names = importedNames(readSkill(file));
      total += names.length;
      expect(names.length, `${name} imports nothing from agentdb`).toBeGreaterThan(0);
      expect(names.filter((imported) => !exported.has(imported)), name).toEqual([]);
    }
    expect(total).toBeGreaterThan(0);
  }, 120_000);
});
