/**
 * `deployment rollback --steps N` declared the option (default 1) but always
 * rolled back exactly one deployment: the action read `envHistory[1]` and never
 * looked at `ctx.flags.steps`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deploymentCommand } from '../src/commands/deployment.js';
import type { CommandContext } from '../src/types.js';

const rollback = deploymentCommand.subcommands!.find((c) => c.name === 'rollback')!;

function seed(cwd: string, versions: string[]): void {
  mkdirSync(join(cwd, '.claude-flow'), { recursive: true });
  const history = versions.map((version, i) => ({
    id: `d${i}`,
    environment: 'prod',
    version,
    status: 'deployed',
    timestamp: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  }));
  writeFileSync(
    join(cwd, '.claude-flow', 'deployments.json'),
    JSON.stringify({ environments: {}, history, activeDeployment: `d${versions.length - 1}` }),
  );
}

function state(cwd: string) {
  return JSON.parse(readFileSync(join(cwd, '.claude-flow', 'deployments.json'), 'utf-8'));
}

function ctx(cwd: string, flags: Record<string, unknown>): CommandContext {
  return { args: [], flags, cwd, interactive: false } as unknown as CommandContext;
}

describe('deployment rollback --steps', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'rollback-steps-'));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('rolls back one deployment by default', async () => {
    seed(cwd, ['v1', 'v2', 'v3']);
    const result = await rollback.action!(ctx(cwd, { env: 'prod' }));
    expect(result.success).toBe(true);
    expect(state(cwd).history.at(-1).version).toBe('v2');
  });

  it('rolls back the requested number of deployments', async () => {
    seed(cwd, ['v1', 'v2', 'v3']);
    const result = await rollback.action!(ctx(cwd, { env: 'prod', steps: 2 }));
    expect(result.success).toBe(true);
    expect(state(cwd).history.at(-1).version).toBe('v1');
  });

  it('refuses when there are not enough previous deployments', async () => {
    seed(cwd, ['v1', 'v2']);
    const result = await rollback.action!(ctx(cwd, { env: 'prod', steps: 2 }));
    expect(result.success).toBe(false);
    expect(state(cwd).history).toHaveLength(2);
  });

  it('rejects a steps value that is not a positive integer', async () => {
    seed(cwd, ['v1', 'v2', 'v3']);
    const result = await rollback.action!(ctx(cwd, { env: 'prod', steps: 0 }));
    expect(result.success).toBe(false);
    expect(state(cwd).history).toHaveLength(3);
  });
});
