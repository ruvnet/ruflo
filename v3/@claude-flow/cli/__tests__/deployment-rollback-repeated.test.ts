/**
 * `deployment rollback` adds a record for the version it goes back to. The next
 * rollback took the older record of that same version for the previous deployment,
 * so it went "from v2 to v2". After `--steps 2` or `--version` it even went forward.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deploymentCommand } from '../src/commands/deployment.js';
import { output } from '../src/output.js';
import type { CommandContext, CommandResult } from '../src/types.js';

let cwd: string;

async function run(name: string, flags: Record<string, unknown>): Promise<CommandResult> {
  const command = deploymentCommand.subcommands!.find((c) => c.name === name)!;
  return (await command.action!({ args: [], flags: { env: 'prod', ...flags }, cwd, interactive: false } as unknown as CommandContext))!;
}

const file = () => join(cwd, '.claude-flow', 'deployments.json');
const history = () => JSON.parse(readFileSync(file(), 'utf-8')).history;

async function deploy(...versions: string[]): Promise<void> {
  for (const version of versions) await run('deploy', { version });
}

/** Rolls back and returns the version it landed on, or null when it refused. */
async function rollback(flags: Record<string, unknown> = {}): Promise<string | null> {
  const before = history();
  const result = await run('rollback', flags);
  if (result.success) return history().at(-1).version;
  expect(result.exitCode).toBe(1);
  expect(history()).toEqual(before);
  return null;
}

/** A state file as written before rollbacks saved the record they went back to. */
function oldFile(...records: [version: string, status: string, description?: string][]): void {
  mkdirSync(join(cwd, '.claude-flow'), { recursive: true });
  writeFileSync(file(), JSON.stringify({
    environments: {},
    history: records.map(([version, status, description], i) => ({
      id: `d${i}`, environment: 'prod', version, status, description, timestamp: new Date(i).toISOString(),
    })),
  }));
}

describe('deployment rollback after a rollback', () => {
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'rollback-repeated-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('goes one version further back each time, then refuses', async () => {
    await deploy('v1', 'v2', 'v3');
    expect(await rollback()).toBe('v2');
    expect(await rollback()).toBe('v1');
    expect(history().at(-1).description).toBe('Rollback from v2 to v1');
    expect(await rollback()).toBeNull();
  });

  it('counts --steps from the version it went back to', async () => {
    await deploy('v1', 'v2', 'v3', 'v4');
    expect(await rollback()).toBe('v3');
    expect(await rollback({ steps: 3 })).toBeNull();
    expect(await rollback({ steps: 2 })).toBe('v1');
  });

  it('does not go forward to a version that --steps skipped', async () => {
    await deploy('v1', 'v2', 'v3');
    expect(await rollback({ steps: 2 })).toBe('v1');
    expect(await rollback()).toBeNull();
  });

  it('continues from the version chosen with --version, which can also be a skipped one', async () => {
    await deploy('v1', 'v2', 'v3', 'v4');
    expect(await rollback({ version: 'v2' })).toBe('v2');
    expect(await rollback()).toBe('v1');
    expect(await rollback({ version: 'v3' })).toBe('v3');
    expect(await rollback()).toBe('v2');
  });

  it('says how many deployments are left', async () => {
    const warning = vi.spyOn(output, 'printWarning');
    await deploy('v1', 'v2', 'v3');
    await rollback();
    await rollback({ steps: 3 });
    expect(warning).toHaveBeenLastCalledWith('Only 1 previous deployment(s) to rollback to, cannot go back 3');
    await rollback();
    await rollback();
    expect(warning).toHaveBeenLastCalledWith('No previous deployment to rollback to');
  });

  it('keeps its place when --version names the running version', async () => {
    await deploy('v1', 'v2', 'v3', 'v2');
    expect(await rollback({ version: 'v2' })).toBe('v2');
    expect(await rollback()).toBe('v3');
    expect(await rollback()).toBe('v2');
    expect(await rollback({ version: 'v2' })).toBe('v2');
    expect(await rollback()).toBe('v1');
  });

  it.each(['Back to v2', 'Rollback from v3 by hand'])('takes a deploy described as "%s" for a deploy', async (description) => {
    await deploy('v1', 'v2', 'v3');
    await run('deploy', { version: 'v2', description });
    expect(await rollback()).toBe('v3');
  });

  it('returns to the rolled back version after a new deploy', async () => {
    await deploy('v1', 'v2', 'v3');
    await rollback();
    await deploy('v4');
    expect(await rollback()).toBe('v2');
    expect(await rollback()).toBe('v1');
    expect(await rollback()).toBeNull();
  });

  it('still counts a version that was deployed twice as two deployments', async () => {
    await deploy('v1', 'v2', 'v3', 'v2', 'v4');
    expect(await rollback({ steps: 3 })).toBe('v2');
    expect(await rollback()).toBe('v1');
  });

  it('keeps environments apart', async () => {
    await deploy('v1', 'v2', 'v3');
    await run('deploy', { env: 'staging', version: 'v2' });
    await rollback();
    await run('deploy', { env: 'staging', version: 'v5' });
    expect(await rollback()).toBe('v1');
    expect(await rollback({ env: 'staging' })).toBe('v2');
    expect(await rollback({ env: 'staging' })).toBeNull();
  });

  it('gets out of a state file where the same version was rolled back to again', async () => {
    oldFile(
      ['v1', 'deployed'],
      ['v2', 'deployed'],
      ['v3', 'rolled-back'],
      ['v2', 'rolled-back', 'Rollback from v3 to v2'],
      ['v2', 'deployed', 'Rollback from v2 to v2'],
    );
    expect(await rollback()).toBe('v1');
    expect(await rollback()).toBeNull();
  });

  it('takes the deploy that was not rolled back in an old state file', async () => {
    oldFile(
      ['v1', 'deployed'],
      ['v2', 'deployed'],
      ['v2', 'rolled-back'],
      ['v2', 'deployed', 'Rollback from v2 to v2'],
    );
    expect(await rollback()).toBe('v1');
  });

  it('takes the newest of two such deploys in an old state file', async () => {
    oldFile(
      ['v1', 'deployed'],
      ['v2', 'deployed'],
      ['v3', 'deployed'],
      ['v2', 'deployed'],
      ['v4', 'rolled-back'],
      ['v2', 'deployed', 'Rollback from v4 to v2'],
    );
    expect(await rollback()).toBe('v3');
  });

  it('skips failed and rolled back records', async () => {
    oldFile(
      ['v1', 'deployed'],
      ['v2', 'failed'],
      ['v3', 'rolled-back'],
      ['v3', 'deployed', 'Rollback from v3 to v3'],
    );
    expect(await rollback()).toBe('v1');
  });
});
