/**
 * `claims list` declared --user, --role and --resource (and its own example
 * is `claims list -u user123`), but the action ignored its flags and always
 * printed every role, user and default claim.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimsCommand } from '../src/commands/claims.js';

const SAVED_CWD = process.cwd();
const list = claimsCommand.subcommands!.find((c) => c.name === 'list')!;

type Listed = {
  roles: Record<string, string[]>;
  users: Record<string, { role?: string; claims?: string[] }>;
  defaultClaims: string[];
};

describe('claims list filters', () => {
  let project: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'claims-list-'));
    mkdirSync(join(project, '.claude-flow'), { recursive: true });
    writeFileSync(
      join(project, '.claude-flow', 'claims.json'),
      JSON.stringify({
        roles: {
          admin: ['*'],
          developer: ['swarm:*', 'memory:*'],
          viewer: ['*:list', 'memory:read'],
        },
        users: {
          alice: { role: 'admin' },
          bob: { role: 'developer', claims: ['task:create', 'memory:write'] },
          carol: { role: 'viewer' },
        },
        defaultClaims: ['swarm:status', 'memory:read', 'task:create'],
      }),
    );
    process.chdir(project);
  });

  afterEach(() => {
    process.chdir(SAVED_CWD);
    rmSync(project, { recursive: true, force: true });
  });

  const run = async (flags: Record<string, unknown>) => {
    const result = await list.action!({ args: [], flags, cwd: project, interactive: false } as never);
    expect(result).toMatchObject({ success: true });
    return (result as { data: Listed }).data;
  };

  it('lists everything without filters', async () => {
    const data = await run({});
    expect(Object.keys(data.roles)).toEqual(['admin', 'developer', 'viewer']);
    expect(Object.keys(data.users)).toEqual(['alice', 'bob', 'carol']);
    expect(data.defaultClaims).toHaveLength(3);
  });

  it('--user shows only that user and their role', async () => {
    const data = await run({ user: 'bob' });
    expect(Object.keys(data.users)).toEqual(['bob']);
    expect(Object.keys(data.roles)).toEqual(['developer']);
  });

  it('--role shows only that role and its users', async () => {
    const data = await run({ role: 'viewer' });
    expect(Object.keys(data.roles)).toEqual(['viewer']);
    expect(Object.keys(data.users)).toEqual(['carol']);
  });

  it('--resource keeps only the claims that cover that resource', async () => {
    const data = await run({ resource: 'memory' });
    expect(data.roles).toEqual({
      admin: ['*'],
      developer: ['memory:*'],
      viewer: ['*:list', 'memory:read'],
    });
    expect(data.users.bob.claims).toEqual(['memory:write']);
    expect(data.defaultClaims).toEqual(['memory:read']);
  });
});
