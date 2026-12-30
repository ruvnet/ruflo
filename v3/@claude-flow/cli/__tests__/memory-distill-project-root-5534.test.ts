/**
 * #5534: `memory distill status` and `config` must resolve the default DB
 * the way `run` does — anchored to the nearest enclosing Ruflo project root.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import type { Command, CommandContext } from '../src/types.js';
import { distillCommand } from '../src/commands/memory-distill.js';
import { anchorToProjectRoot } from '../src/services/project-root.js';

function makeCtx(flags: Record<string, unknown>, cwd: string): CommandContext {
  return { args: [], flags: { _: [], ...flags }, cwd, interactive: false } as CommandContext;
}

function sub(name: string): Command {
  const cmd = distillCommand.subcommands?.find((c) => c.name === name);
  if (!cmd?.action) throw new Error(`memory distill ${name} has no action`);
  return cmd;
}

describe('#5534 memory distill path selection below the project root', () => {
  let base: string;
  let projectRoot: string;
  let deep: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'distill-paths-5534-'));
    projectRoot = join(base, 'project');
    deep = join(projectRoot, 'src', 'deep');
    mkdirSync(join(projectRoot, '.git'), { recursive: true });
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(projectRoot, 'claude-flow.config.json'), '{}\n');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('status and config report the primary DB that run selects', async () => {
    const runResult = await sub('run').action!(makeCtx({ dryRun: true }, deep));
    expect(runResult?.success).toBe(true);
    const runData = runResult?.data as any;

    const statusResult = await sub('status').action!(makeCtx({}, deep));
    expect(statusResult?.success).toBe(true);
    const statusData = statusResult?.data as any;

    const configResult = await sub('config').action!(makeCtx({}, deep));
    expect(configResult?.success).toBe(true);
    const configData = configResult?.data as any;

    const expected = join(projectRoot, '.swarm', 'memory.db');
    expect(runData.dbPath).toBe(expected);
    expect(statusData.dbPath).toBe(expected);
    expect(configData.dbPath).toBe(expected);
    expect(statusData.reason).toBe('no-db');
  });

  it('honors the nearest enclosing Ruflo project marker', async () => {
    const nested = join(projectRoot, 'packages', 'pkg');
    const nestedDeep = join(nested, 'src');
    mkdirSync(nestedDeep, { recursive: true });
    writeFileSync(join(nested, 'claude-flow.config.json'), '{}\n');

    const statusResult = await sub('status').action!(makeCtx({}, nestedDeep));
    expect(statusResult?.success).toBe(true);
    const statusData = statusResult?.data as any;

    const configResult = await sub('config').action!(makeCtx({}, nestedDeep));
    expect(configResult?.success).toBe(true);
    const configData = configResult?.data as any;

    const expected = join(nested, '.swarm', 'memory.db');
    expect(statusData.dbPath).toBe(expected);
    expect(configData.dbPath).toBe(expected);
    expect(anchorToProjectRoot(nestedDeep)).toBe(nested);
  });
});
