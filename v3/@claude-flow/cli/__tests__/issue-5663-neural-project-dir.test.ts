/**
 * #5663: learned patterns of a Ruflo project that has no .claude-flow folder
 * yet (for example a fresh clone with .claude/settings.json committed) were
 * written to ~/.claude-flow/neural, shared by every project in that state.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getNeuralDataDir } from '../src/memory/intelligence.js';

let base: string;
let originalCwd: string;
let originalHome: string | undefined;
let originalCwdEnv: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'ruflo-5663-'));
  originalCwd = process.cwd();
  originalHome = process.env.HOME;
  originalCwdEnv = process.env.CLAUDE_FLOW_CWD;
  mkdirSync(join(base, 'home'));
  process.env.HOME = join(base, 'home');
  delete process.env.CLAUDE_FLOW_CWD;
});

afterEach(() => {
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalCwdEnv === undefined) delete process.env.CLAUDE_FLOW_CWD;
  else process.env.CLAUDE_FLOW_CWD = originalCwdEnv;
  rmSync(base, { recursive: true, force: true });
});

describe('#5663 neural data dir for a Ruflo project without .claude-flow', () => {
  it('stores patterns in the project instead of the shared home directory', () => {
    const project = join(base, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(join(project, '.claude'));
    writeFileSync(join(project, '.claude', 'settings.json'), '{"claudeFlow":{}}');
    process.chdir(project);
    expect(getNeuralDataDir()).toBe(join(project, '.claude-flow', 'neural'));
  });

  it('keeps using a project .claude-flow directory when it exists', () => {
    const project = join(base, 'withdir');
    mkdirSync(join(project, '.claude-flow'), { recursive: true });
    process.chdir(project);
    expect(getNeuralDataDir()).toBe(join(project, '.claude-flow', 'neural'));
  });

  it('still falls back to the home directory outside a Ruflo project', () => {
    const plain = join(base, 'plain');
    mkdirSync(join(plain, '.git'), { recursive: true });
    process.chdir(plain);
    expect(getNeuralDataDir()).toBe(join(homedir(), '.claude-flow', 'neural'));
  });
});
