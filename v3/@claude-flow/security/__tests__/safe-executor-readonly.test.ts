/**
 * Read-only executor: only read operations may run.
 *
 * createReadOnlyExecutor() used to allow `find` and `git` with any arguments,
 * so `find <path> -delete`, `git clean -fdx` or `git checkout -- .` removed or
 * overwrote files from an executor described as read-only.
 *
 * child_process is mocked: no command in this file is ever executed, so a
 * regression cannot touch a real repository.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const { execFileMock, spawnMock } = vi.hoisted(() => ({
  execFileMock: vi.fn((_file: string, _args: string[], _opts: unknown, cb: (e: unknown, r: unknown) => void) => {
    cb(null, { stdout: '', stderr: '' });
  }),
  spawnMock: vi.fn(() => {
    throw new Error('spawn must not be reached in these tests');
  }),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: execFileMock, spawn: spawnMock };
});

import { createReadOnlyExecutor, SafeExecutor, SafeExecutorError } from '../src/safe-executor.js';
import { readOnlyViolation } from '../src/read-only-policy.js';

const DESTRUCTIVE: string[][] = [
  ['find', '/tmp/x', '-delete'],
  ['find', '.', '-exec', 'rm', '{}', '+'],
  ['find', '.', '-execdir', 'rm', '{}', '+'],
  ['find', '.', '-ok', 'rm', '{}', '+'],
  ['find', '.', '-okdir', 'rm', '{}', '+'],
  ['find', '.', '-fprint', 'victim'],
  ['find', '.', '-fprintf', 'victim', '%p'],
  ['find', '.', '-fls', 'victim'],
  ['git', 'clean', '-fdx'],
  ['git', 'rm', '-r', '.'],
  ['git', 'checkout', '--', '.'],
  ['git', 'restore', '.'],
  ['git', 'reset', '--hard'],
  ['git', 'stash'],
  ['git', 'branch', '-D', 'main'],
  ['git', 'tag', '-d', 'v1'],
  ['git', 'push', '--delete', 'origin', 'main'],
  ['git', 'gc', '--prune=now'],
  ['git', 'config', 'core.pager', 'rm'],
  ['git', '-c', 'core.pager=rm', 'log'],
  ['git', '-C', '/', 'clean', '-fdx'],
  ['git', '--git-dir=/tmp/x', 'log'],
  ['git', 'diff', '--output=victim'],
  ['git', 'log', '--output', 'victim'],
  ['git', 'grep', '-Orm', 'x'],
  ['git', 'grep', '--open-files-in-pager=rm', 'x'],
  ['git', 'diff', '--ext-diff'],
  ['git', 'cat-file', '--filters', 'HEAD:x'],
  // bundled short flags and abbreviated long options
  ['git', 'grep', '-nOrm', 'x'],
  ['git', 'grep', '-inOrm', 'x'],
  ['git', 'grep', '--open=rm', 'x'],
  ['git', 'grep', '--open-files-in=rm', 'x'],
  ['git', 'diff', '--ext'],
  ['git', 'diff', '--out=victim'],
  ['git', 'show', '--textc'],
  ['git', 'cat-file', '--filt', 'HEAD:x'],
  ['git', 'log', '--help'],
  ['git', 'log', '--end-of-options', '--output=victim'],
  ['git'],
];

describe('createReadOnlyExecutor', () => {
  let executor: SafeExecutor;

  beforeEach(() => {
    execFileMock.mockClear();
    spawnMock.mockClear();
    executor = createReadOnlyExecutor();
  });

  it.each(DESTRUCTIVE.map((argv) => [argv.join(' '), argv]))('rejects `%s` without running it', async (_label, argv) => {
    const [cmd, ...args] = argv as string[];
    await expect(executor.execute(cmd, args)).rejects.toMatchObject({ code: 'READ_ONLY_VIOLATION' });
    expect(() => executor.executeStreaming(cmd, args)).toThrow(SafeExecutorError);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses to widen its allowlist at runtime', () => {
    expect(() => executor.allowCommand('truncate')).toThrow(SafeExecutorError);
    expect(() => executor.allowCommand('node')).toThrow(SafeExecutorError);
    expect(executor.isCommandAllowed('truncate')).toBe(false);
  });

  it.each([
    ['cat', ['README.md']],
    ['head', ['-n', '5', 'README.md']],
    ['tail', ['-n', '5', 'README.md']],
    ['ls', ['-la', 'src']],
    ['grep', ['-rn', 'TODO', 'src']],
    ['which', ['git']],
    ['echo', ['hello']],
    ['find', ['.', '-maxdepth', '2', '-type', 'f', '-name', '*.ts', '-print']],
    ['find', ['.', '(', '-name', 'a', '-o', '-iname', 'b', ')', '-not', '-path', './node_modules/*']],
    ['git', ['--version']],
    ['git', ['status', '--short']],
    ['git', ['log', '-5', '--oneline', '--', 'src']],
    ['git', ['diff', '--stat', 'HEAD~1']],
    ['git', ['show', 'HEAD:package.json']],
    ['git', ['rev-parse', 'HEAD']],
    ['git', ['ls-files', '-z']],
    ['git', ['blame', '-L', '1,5', 'README.md']],
    ['git', ['grep', '-n', 'createReadOnlyExecutor']],
  ] as const)('still runs `%s %j`', async (cmd, args) => {
    await expect(executor.execute(cmd, [...args])).resolves.toMatchObject({ exitCode: 0 });
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it('passes cwd and env through to execFile', async () => {
    const scoped = createReadOnlyExecutor({ cwd: '/tmp', env: { PATH: '/usr/bin' } });
    await scoped.execute('ls', []);
    expect(execFileMock.mock.calls[0][2]).toMatchObject({ cwd: '/tmp', env: { PATH: '/usr/bin' }, shell: false });
  });

  it('does not affect an executor that is not read-only', async () => {
    const plain = new SafeExecutor({ allowedCommands: ['find'] });
    expect(() => plain.allowCommand('cat')).not.toThrow();
    await expect(plain.execute('find', ['.', '-name', 'x'])).resolves.toMatchObject({ exitCode: 0 });
  });
});

describe('readOnlyViolation', () => {
  it('refuses a command that has no read-only policy', () => {
    expect(readOnlyViolation('node', ['-e', 'require("fs").rmSync("x")'])).toMatch(/not permitted/);
    expect(readOnlyViolation('truncate', ['-s0', 'x'])).toMatch(/not permitted/);
    expect(readOnlyViolation('constructor', [])).toMatch(/not permitted/);
  });

  it('does not treat pathspecs after -- as git options', () => {
    expect(readOnlyViolation('git', ['log', '--', '--output'])).toBeNull();
  });
});
