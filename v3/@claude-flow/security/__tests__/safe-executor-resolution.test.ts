/**
 * SafeExecutor command resolution tests.
 *
 * The allowlist must name a program, not a file name. A path-qualified or
 * project-local executable that merely shares a basename with an allowlisted
 * command must be refused, and bare names must only resolve from trusted,
 * absolute PATH entries outside the working directory.
 *
 * Safety: every executor runs with cwd set to a throwaway os.tmpdir() dir.
 * The only programs that can run are harmless `echo` scripts planted in
 * throwaway tmp dirs: the ones the assertions require to be refused, and one
 * that prints "ok" from a second tmp dir outside the working directory.
 * Nothing touches a real repository, the shared .git, or $HOME.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, rmSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { SafeExecutor, SafeExecutorError } from '../src/safe-executor.js';
import { matchesAllowlist, programName } from '../src/command-resolver.js';

const isPosix = process.platform !== 'win32';
const FAKE = 'ruflo-safe-exec-probe';

const OK_TOOL = 'ruflo-safe-exec-ok';

describe('command-resolver Windows name normalization', () => {
  it('matches names case-insensitively with an optional executable suffix', () => {
    expect(matchesAllowlist('GIT.EXE', ['git'], 'win32')).toBe(true);
    expect(matchesAllowlist('git', ['git.exe'], 'win32')).toBe(true);
    expect(matchesAllowlist('Git.Cmd', ['git'], 'win32')).toBe(true);
    expect(matchesAllowlist('gitx', ['git'], 'win32')).toBe(false);
    expect(programName('SUDO.EXE', 'win32')).toBe('sudo');
  });

  it('keeps POSIX names exact', () => {
    expect(matchesAllowlist('GIT', ['git'], 'linux')).toBe(false);
    expect(matchesAllowlist('git.exe', ['git'], 'linux')).toBe(false);
  });
});

describe.skipIf(!isPosix)('SafeExecutor trusted command resolution', () => {
  let dir: string;
  let tools: string;

  const plant = (file: string, output = 'PLANTED') => {
    writeFileSync(file, `#!/bin/sh\necho ${output}\n`);
    chmodSync(file, 0o755);
  };

  beforeAll(() => {
    tools = realpathSync(mkdtempSync(path.join(tmpdir(), 'safe-exec-tools-')));
    plant(path.join(tools, OK_TOOL), 'ok');
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'safe-exec-')));
    plant(path.join(dir, 'git'));
    plant(path.join(dir, FAKE));
    mkdirSync(path.join(dir, 'bin'));
    plant(path.join(dir, 'bin', FAKE));
    mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
    plant(path.join(dir, 'node_modules', '.bin', 'git'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  });

  it('rejects an absolute path whose basename is allowlisted', async () => {
    const ex = new SafeExecutor({ allowedCommands: ['git'], cwd: dir });
    const planted = path.join(dir, 'git');
    expect(ex.isCommandAllowed(planted)).toBe(false);
    await expect(ex.execute(planted, ['status'])).rejects.toMatchObject({
      code: 'COMMAND_NOT_ALLOWED',
    });
    expect(() => ex.executeStreaming(planted)).toThrow(SafeExecutorError);
  });

  it('rejects project-relative paths with an allowlisted basename', async () => {
    const ex = new SafeExecutor({ allowedCommands: ['git'], cwd: dir });
    for (const cmd of ['./git', 'node_modules/.bin/git', `..${path.sep}${path.basename(dir)}/git`]) {
      expect(ex.isCommandAllowed(cmd)).toBe(false);
      await expect(ex.execute(cmd)).rejects.toMatchObject({ code: 'COMMAND_NOT_ALLOWED' });
    }
  });

  it('does not resolve bare names through relative or empty PATH entries', async () => {
    for (const PATH of ['.', '', 'bin', `.:${process.env.PATH ?? ''}`, `:${process.env.PATH ?? ''}`]) {
      const ex = new SafeExecutor({
        allowedCommands: [FAKE],
        cwd: dir,
        env: { ...process.env, PATH },
      });
      await expect(ex.execute(FAKE)).rejects.toMatchObject({ code: 'COMMAND_NOT_FOUND' });
    }
  });

  it('does not resolve bare names through PATH entries inside the working directory', async () => {
    const ex = new SafeExecutor({
      allowedCommands: [FAKE, 'git'],
      cwd: dir,
      env: {
        ...process.env,
        PATH: [dir, path.join(dir, 'bin'), path.join(dir, 'node_modules', '.bin')].join(path.delimiter),
      },
    });
    await expect(ex.execute(FAKE)).rejects.toMatchObject({ code: 'COMMAND_NOT_FOUND' });
    await expect(ex.execute('git')).rejects.toMatchObject({ code: 'COMMAND_NOT_FOUND' });
  });

  it('does not resolve bare names through an ancestor node_modules/.bin', async () => {
    // npm/npx prepend node_modules/.bin for every ancestor of the cwd.
    const ex = new SafeExecutor({
      allowedCommands: ['git'],
      cwd: path.join(dir, 'bin'),
      env: { ...process.env, PATH: path.join(dir, 'node_modules', '.bin') },
    });
    await expect(ex.execute('git')).rejects.toMatchObject({ code: 'COMMAND_NOT_FOUND' });
  });

  it('runs an explicitly allowlisted absolute path', async () => {
    const tool = path.join(tools, OK_TOOL);
    const ex = new SafeExecutor({ allowedCommands: [tool], cwd: dir });
    const result = await ex.execute(tool);
    expect(result.stdout.trim()).toBe('ok');
  });

  it('an allowlisted absolute path does not authorise a bare name or other path', () => {
    const ex = new SafeExecutor({ allowedCommands: [path.join(tools, OK_TOOL)], cwd: dir });
    expect(ex.isCommandAllowed(OK_TOOL)).toBe(false);
    expect(ex.isCommandAllowed(path.join(dir, OK_TOOL))).toBe(false);
  });

  it('still resolves bare names from trusted PATH entries', async () => {
    const ex = new SafeExecutor({
      allowedCommands: [OK_TOOL],
      cwd: dir,
      env: { ...process.env, PATH: tools },
    });
    const result = await ex.execute(OK_TOOL);
    expect(result.stdout.trim()).toBe('ok');
    expect(result.command).toBe(OK_TOOL);
  });

  it('refuses relative-path entries in the allowlist', () => {
    expect(() => new SafeExecutor({ allowedCommands: ['./git'] })).toThrow(SafeExecutorError);
    const ex = new SafeExecutor({ allowedCommands: ['node'] });
    expect(() => ex.allowCommand('bin/git')).toThrow(SafeExecutorError);
  });

  it('refuses dangerous commands given as absolute paths', () => {
    expect(() => new SafeExecutor({ allowedCommands: ['/bin/rm'] })).toThrow(SafeExecutorError);
  });
});
