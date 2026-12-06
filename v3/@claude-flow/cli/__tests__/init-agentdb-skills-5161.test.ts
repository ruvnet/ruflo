import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registeredToolNames, skillToolRefs } from '../../../../scripts/audit-skill-mcp-tools.mjs';

const CLI_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKILLS_ROOT = join(CLI_ROOT, '.claude', 'skills');
const SKILLS = ['agentdb-advanced', 'agentdb-optimization', 'agentdb-learning'].map((name) => ({
  name,
  file: join(SKILLS_ROOT, name, 'SKILL.md'),
}));

// agentdb is a regular dependency of @claude-flow/cli, so it must resolve; no silent skip.
const requireFromCli = createRequire(join(CLI_ROOT, 'package.json'));
const AGENTDB_ROOT = dirname(requireFromCli.resolve('agentdb/package.json'));

function readSkill(file: string): string {
  expect(existsSync(file)).toBe(true);
  const text = readFileSync(file, 'utf8');
  expect(text.length).toBeGreaterThan(0);
  return text;
}

/** Top-level verbs the shipped agentdb CLI dispatches, read from its own source. */
function agentdbTopLevelVerbs(): Set<string> {
  const pkg = JSON.parse(readFileSync(join(AGENTDB_ROOT, 'package.json'), 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.agentdb;
  const source = readFileSync(join(AGENTDB_ROOT, bin), 'utf8');
  const start = source.indexOf("if (command === 'mcp')");
  const end = source.indexOf('Unknown command', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const verbs = new Set<string>();
  for (const m of source.slice(start, end).matchAll(/command === '([a-z][a-z-]*)'/g)) verbs.add(m[1]);
  return verbs;
}

/** Fenced code blocks only: the prose names the removed interfaces to warn against them. */
function codeBlocks(text: string): string {
  return [...text.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map((m) => m[1]).join('\n');
}

function documentedVerbs(text: string): string[] {
  return [...text.matchAll(/npx agentdb@latest ([a-z][a-z-]*)/g)].map((m) => m[1]);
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

describe('init-installed AgentDB skills use shipped interfaces (#5161)', () => {
  it('no longer teach the missing factory, plugin verbs or QUIC option in code', () => {
    for (const { name, file } of SKILLS) {
      const text = readSkill(file);
      const code = codeBlocks(text);
      expect(code.length, `${name} has no code blocks`).toBeGreaterThan(0);
      for (const dead of [
        'createAgentDBAdapter',
        'create-plugin',
        'list-templates',
        'list-plugins',
        'plugin-info',
        'enableQUICSync',
        "from 'agentic-flow/reasoningbank'",
      ]) {
        expect(code, `${name} still uses ${dead}`).not.toContain(dead);
      }
      const description = /^description:\s*"([^"]*)"/m.exec(text)?.[1] ?? '';
      expect(description.length).toBeGreaterThan(0);
      for (const claim of ['150x', '12,500x', '4-32x', 'QUIC']) {
        expect(description, `${name} description still claims ${claim}`).not.toContain(claim);
      }
    }
  });

  it('only documents agentdb CLI verbs the shipped CLI dispatches', () => {
    const verbs = agentdbTopLevelVerbs();
    expect(verbs.has('init')).toBe(true);
    for (const { name, file } of SKILLS) {
      const documented = documentedVerbs(readSkill(file));
      expect(documented.length, `${name} documents no agentdb verbs`).toBeGreaterThan(0);
      expect(documented.filter((verb) => !verbs.has(verb)), name).toEqual([]);
    }
  });

  it('only imports names the agentdb package exports', async () => {
    const agentdb = await import(requireFromCli.resolve('agentdb'));
    const exported = new Set(Object.keys(agentdb));
    let total = 0;
    for (const { name, file } of SKILLS) {
      const names = importedNames(readSkill(file));
      total += names.length;
      expect(names.filter((n) => !exported.has(n)), name).toEqual([]);
    }
    expect(total).toBeGreaterThan(0);
  }, 120_000);

  it('only references registered ruflo MCP tools', () => {
    const registered = registeredToolNames();
    for (const { name, file } of SKILLS) {
      const refs = skillToolRefs(readSkill(file));
      expect(refs.length, `${name} references no MCP tools`).toBeGreaterThan(0);
      expect(refs.filter((ref) => !registered.has(ref.tool)).map((ref) => ref.tool), name).toEqual([]);
    }
  });
});
