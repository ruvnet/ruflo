/**
 * On Windows npm is a .cmd shim, so `execFileSync('npm', ...)` without a shell
 * fails with ENOENT. `update all`, `update rollback` and the MCP auto-install
 * called it that way and never installed anything there.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { execFileSync, spawnSync } = vi.hoisted(() => ({
  execFileSync: vi.fn(() => ''),
  spawnSync: vi.fn(() => ({ status: 0 })),
}));
vi.mock('child_process', async (original) => ({ ...(await original<typeof import('child_process')>()), execFileSync, spawnSync }));

// executor.ts resolves ~/.claude-flow/update-history.json at import time.
const home = mkdtempSync(join(tmpdir(), 'ruflo-npm-invocation-'));
vi.stubEnv('HOME', home);
vi.stubEnv('USERPROFILE', home);
const { executeUpdate, rollbackUpdate } = await import('../src/update/executor.js');
const { autoInstallPackage } = await import('../src/mcp-tools/auto-install.js');
const { npmInvocation } = await import('../src/runtime/npm-invocation.js');

const realPlatform = process.platform;
const setPlatform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value });

beforeEach(() => {
  setPlatform(realPlatform);
  execFileSync.mockClear();
  spawnSync.mockClear();
});
afterAll(() => {
  setPlatform(realPlatform);
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const update = {
  package: '@claude-flow/cli',
  currentVersion: '3.0.0',
  latestVersion: '3.0.1',
} as Parameters<typeof executeUpdate>[0];

describe('npm calls per platform', () => {
  it.each([
    ['win32', 'cmd.exe', ['/d', '/s', '/c', 'npm']],
    ['linux', 'npm', []],
  ] as const)('installs, rolls back and auto-installs on %s', async (platform, command, prefix) => {
    setPlatform(platform);

    expect((await executeUpdate(update, {})).success).toBe(true);
    expect(execFileSync).toHaveBeenLastCalledWith(
      command, [...prefix, 'install', '@claude-flow/cli@3.0.1', '--save-exact'], expect.objectContaining({ shell: false }));

    expect((await rollbackUpdate('@claude-flow/cli')).success).toBe(true);
    expect(execFileSync).toHaveBeenLastCalledWith(
      command, [...prefix, 'install', '@claude-flow/cli@3.0.0', '--save-exact'], expect.objectContaining({ shell: false }));

    const name = `example-${platform}`;
    expect(await autoInstallPackage(name, { silent: true })).toBe(true);
    expect(spawnSync).toHaveBeenLastCalledWith(
      command, [...prefix, 'install', name, '--no-save'], expect.objectContaining({ shell: false }));
  });

  it('keeps a caret range intact through cmd.exe', () => {
    expect(npmInvocation(['install', 'pkg@^1.0.0'], 'win32')[1].at(-1)).toBe('pkg@^^1.0.0');
    expect(npmInvocation(['install', 'pkg@^1.0.0'], 'linux')[1].at(-1)).toBe('pkg@^1.0.0');
  });
});
