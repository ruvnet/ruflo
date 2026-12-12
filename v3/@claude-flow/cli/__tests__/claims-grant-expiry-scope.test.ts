/**
 * `claims grant` declared --expires (e.g. 24h) and --scope, but ignored both
 * and saved a permanent, global grant. A user asking for a 24-hour grant got
 * one that never expires. Until expiry and scopes exist, refuse them.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimsCommand } from '../src/commands/claims.js';

const SAVED_CWD = process.cwd();
const grant = claimsCommand.subcommands!.find((c) => c.name === 'grant')!;

describe('claims grant --expires / --scope', () => {
  let project: string;
  const configFile = () => join(project, '.claude-flow', 'claims.json');

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'claims-grant-'));
    process.chdir(project);
  });

  afterEach(() => {
    process.chdir(SAVED_CWD);
    rmSync(project, { recursive: true, force: true });
  });

  const run = (flags: Record<string, unknown>) =>
    grant.action!({ args: [], flags, cwd: project, interactive: false } as never);

  it('refuses --expires instead of saving a permanent grant', async () => {
    const result = await run({ claim: 'swarm:create', user: 'bob', expires: '24h', scope: 'global' });
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(existsSync(configFile())).toBe(false);
  });

  it('refuses a scope other than global', async () => {
    const result = await run({ claim: 'swarm:create', user: 'bob', scope: 'namespace' });
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(existsSync(configFile())).toBe(false);
  });

  it('still grants with the default global scope', async () => {
    const result = await run({ claim: 'swarm:create', user: 'bob', scope: 'global' });
    expect(result).toMatchObject({ success: true });
    const saved = JSON.parse(readFileSync(configFile(), 'utf-8'));
    expect(saved.users.bob.claims).toEqual(['swarm:create']);
  });
});
