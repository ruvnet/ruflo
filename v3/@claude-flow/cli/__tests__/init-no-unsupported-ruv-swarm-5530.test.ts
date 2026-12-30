import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_INIT_OPTIONS, FULL_INIT_OPTIONS, type InitOptions } from '../src/init/types.js';
import { executeInit } from '../src/init/executor.js';
import {
  scanDirForUnsupportedRuvSwarm,
  scanUnsupportedRuvSwarm,
} from '../../../../scripts/audit-no-unsupported-ruv-swarm.mjs';
import {
  extractInvocations,
  findUnknown,
  loadCommandTree,
} from '../../../../scripts/audit-skill-cli-commands.mjs';
import {
  registeredToolNames,
  skillToolRefs,
} from '../../../../scripts/audit-skill-mcp-tools.mjs';

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKILLS_ROOT = join(PKG_ROOT, '.claude', 'skills');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function templateOnlyInit(base: InitOptions, overrides: Partial<InitOptions> = {}): InitOptions {
  const targetDir = makeTempDir('ruflo-init-5530-');
  return {
    ...base,
    ...overrides,
    targetDir,
    skipGlobalClaudeMd: true,
    components: {
      ...base.components,
      settings: false,
      skills: true,
      commands: true,
      agents: true,
      helpers: false,
      statusline: false,
      mcp: overrides.components?.mcp ?? false,
      runtime: false,
      claudeMd: false,
    },
  };
}

describe('init templates do not emit unsupported ruv-swarm commands (#5530)', () => {
  const modes: Array<{ name: string; build: () => InitOptions }> = [
    {
      name: 'default',
      build: () => templateOnlyInit(DEFAULT_INIT_OPTIONS),
    },
    {
      name: 'dual',
      build: () =>
        templateOnlyInit(DEFAULT_INIT_OPTIONS, {
          dualMode: true,
          skills: { ...DEFAULT_INIT_OPTIONS.skills, dualMode: true },
          agents: { ...DEFAULT_INIT_OPTIONS.agents, dualMode: true },
        }),
    },
    {
      name: 'full',
      build: () => templateOnlyInit(FULL_INIT_OPTIONS),
    },
    {
      name: 'cloud-enabled',
      build: () =>
        templateOnlyInit(DEFAULT_INIT_OPTIONS, {
          components: {
            ...DEFAULT_INIT_OPTIONS.components,
            settings: false,
            skills: true,
            commands: true,
            agents: true,
            helpers: false,
            statusline: false,
            mcp: true,
            runtime: false,
            claudeMd: false,
          },
          skills: { ...DEFAULT_INIT_OPTIONS.skills, flowNexus: true },
          agents: { ...DEFAULT_INIT_OPTIONS.agents, flowNexus: true },
          mcp: { claudeFlow: true, ruvSwarm: true, flowNexus: true },
        }),
    },
  ];

  for (const mode of modes) {
    it(`${mode.name} init produces zero unsupported ruv-swarm commands across commands, skills, and agents`, async () => {
      const options = mode.build();
      const result = await executeInit(options);
      expect(result.success).toBe(true);

      const claudeDir = join(options.targetDir, '.claude');
      const { filesScanned, hits } = scanDirForUnsupportedRuvSwarm(claudeDir, options.targetDir);
      expect(filesScanned).toBeGreaterThan(0);
      expect(hits).toEqual([]);

      // Verify working unrelated commands remain intact
      const workflowCmd = join(claudeDir, 'commands', 'github', 'workflow-automation.md');
      expect(existsSync(workflowCmd)).toBe(true);
      expect(readFileSync(workflowCmd, 'utf8')).toContain('gh ');

      const projectSkill = join(claudeDir, 'skills', 'github-project-management', 'SKILL.md');
      expect(existsSync(projectSkill)).toBe(true);
      expect(readFileSync(projectSkill, 'utf8')).toContain('gh ');

      // Cloud-enabled init keeps valid ruv-swarm MCP server registration intact
      if (mode.name === 'cloud-enabled') {
        const mcpJson = readFileSync(join(options.targetDir, '.mcp.json'), 'utf8');
        expect(mcpJson).toContain('"ruv-swarm"');
        expect(mcpJson).toContain('"mcp"');
      }
    });
  }

  it('preserves existing customized GitHub command and skill files without --force', async () => {
    const targetDir = makeTempDir('ruflo-init-5530-custom-');
    const customCmdDir = join(targetDir, '.claude', 'commands', 'github');
    const customSkillDir = join(targetDir, '.claude', 'skills', 'github-project-management');
    mkdirSync(customCmdDir, { recursive: true });
    mkdirSync(customSkillDir, { recursive: true });

    const customCmdPath = join(customCmdDir, 'workflow-automation.md');
    const customSkillPath = join(customSkillDir, 'SKILL.md');
    const customCmdContent = '# Custom Project Workflow\nMy custom instructions\n';
    const customSkillContent = '---\nname: github-project-management\ndescription: Custom\n---\nMy custom skill\n';
    writeFileSync(customCmdPath, customCmdContent, 'utf8');
    writeFileSync(customSkillPath, customSkillContent, 'utf8');

    const result = await executeInit({
      ...DEFAULT_INIT_OPTIONS,
      targetDir,
      force: false,
      skipGlobalClaudeMd: true,
      components: {
        ...DEFAULT_INIT_OPTIONS.components,
        settings: false,
        skills: true,
        commands: true,
        agents: true,
        helpers: false,
        statusline: false,
        mcp: false,
        runtime: false,
        claudeMd: false,
      },
    });
    expect(result.success).toBe(true);
    expect(readFileSync(customCmdPath, 'utf8')).toBe(customCmdContent);
    expect(readFileSync(customSkillPath, 'utf8')).toBe(customSkillContent);
  });

  it('repo template trees contain zero unsupported ruv-swarm commands', () => {
    const { filesScanned, hits } = scanUnsupportedRuvSwarm();
    expect(filesScanned).toBeGreaterThan(0);
    expect(hits).toEqual([]);
  });

  it('updated GitHub skills only invoke shipped ruflo CLI commands and registered MCP tools', async () => {
    const tree = await loadCommandTree();
    const registered = registeredToolNames();
    const skills = [
      'github-code-review',
      'github-project-management',
      'github-workflow-automation',
    ];

    for (const name of skills) {
      const file = join(SKILLS_ROOT, name, 'SKILL.md');
      const text = readFileSync(file, 'utf8');
      const invocations = extractInvocations(text);
      expect(findUnknown(tree, file, invocations)).toEqual([]);

      const refs = skillToolRefs(text);
      const unknownTools = refs.filter((r) => !registered.has(r.tool));
      expect(unknownTools).toEqual([]);
    }
  }, 120_000);
});
