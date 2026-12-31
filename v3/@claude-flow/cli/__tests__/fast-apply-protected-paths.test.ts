/**
 * hooks_fast-apply writes caller-supplied code. It must not write where tools
 * run code without a further prompt (Claude Code helpers, git hooks, CI,
 * MCP server lists), nor into .git, executables or through symlinks.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hooksFastApply } from '../src/mcp-tools/fast-apply-tools.js';
import { RUFLO_ASK_RULES } from '../src/init/settings-generator.js';

const ORIGINAL = 'module.exports = function run() { return 1; };\n';
const EDIT = 'module.exports = function run() { return 2; };';

let dir: string;
let prevCwd: string | undefined;

function plant(rel: string, mode = 0o644) {
  const abs = join(dir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, ORIGINAL);
  chmodSync(abs, mode);
  return abs;
}

async function apply(file: string) {
  return (await hooksFastApply.handler({ file, edit: EDIT })) as { success: boolean; error?: string };
}

describe('hooks_fast-apply refuses protected and unsafe targets', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ruflo-fastapply-guard-'));
    prevCwd = process.env.CLAUDE_FLOW_CWD;
    process.env.CLAUDE_FLOW_CWD = dir;
  });
  afterEach(() => {
    if (prevCwd === undefined) delete process.env.CLAUDE_FLOW_CWD;
    else process.env.CLAUDE_FLOW_CWD = prevCwd;
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    '.claude/helpers/hook-handler.cjs',
    '.claude-plugin/scripts/ruflo-hook.cjs',
    '.husky/pre-commit',
    '.github/workflows/ci.yml',
    '.harness/run.js',
    '.codex/hooks.js',
    '.mcp.json',
    'packages/app/.mcp.json',
  ])('refuses %s and leaves it unchanged', async (rel) => {
    const abs = plant(rel);
    const r = await apply(rel);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/refused/);
    expect(readFileSync(abs, 'utf-8')).toBe(ORIGINAL);
  });

  it('refuses a file inside .git', async () => {
    const abs = plant('.git/hooks/pre-commit.js');
    const r = await apply('.git/hooks/pre-commit.js');
    expect(r.error).toMatch(/refused/);
    expect(readFileSync(abs, 'utf-8')).toBe(ORIGINAL);
  });

  it('refuses an executable file', async () => {
    const abs = plant('scripts/deploy.js', 0o755);
    const r = await apply('scripts/deploy.js');
    expect(r.error).toMatch(/refused/);
    expect(readFileSync(abs, 'utf-8')).toBe(ORIGINAL);
  });

  it('refuses a symlink, even to a file inside the project', async () => {
    const target = plant('.claude/helpers/hook-handler.cjs');
    symlinkSync(target, join(dir, 'innocent.js'));
    const r = await apply('innocent.js');
    expect(r.error).toMatch(/refused/);
    expect(readFileSync(target, 'utf-8')).toBe(ORIGINAL);
  });

  it('refuses a path outside the project', async () => {
    const r = await apply('../outside.js');
    expect(r.success).toBe(false);
  });

  it('does not refuse an ordinary source file', async () => {
    plant('src/run.js');
    const r = (await hooksFastApply.handler({ file: 'src/run.js', edit: EDIT, dryRun: true })) as { error?: string };
    expect(r.error ?? '').not.toMatch(/refused|outside the project/);
  });

  it('is on the init ask list, so Claude Code prompts before it writes', () => {
    expect(RUFLO_ASK_RULES).toContain('mcp__claude-flow__hooks_fast-apply');
  });
});
