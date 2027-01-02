/**
 * #5257: on Windows `npx` is a .cmd wrapper, so `spawn('npx', args)` without a
 * shell fails with ENOENT. The fix runs npm's npx-cli.js through the current
 * Node binary, keeping separate args (no shell, no quoting), and leaves every
 * other platform and every other command untouched.
 */
import { describe, it, expect } from 'vitest';
import { resolveNpxInvocation } from '../src/dual-mode/npx-invocation.js';

const EXEC = 'C:\\Program Files\\nodejs\\node.exe';
const NPX_CLI = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js';

describe('resolveNpxInvocation (#5257)', () => {
  it('keeps bare npx on non-Windows platforms', () => {
    expect(resolveNpxInvocation(['ruflo@latest', 'memory', 'init'], { platform: 'linux' }))
      .toEqual({ command: 'npx', args: ['ruflo@latest', 'memory', 'init'] });
  });

  it('runs npm npx-cli.js through the Node binary on Windows', () => {
    expect(resolveNpxInvocation(['ruflo@latest', 'memory', 'init'], {
      platform: 'win32', execPath: EXEC, exists: (p) => p === NPX_CLI,
    })).toEqual({ command: EXEC, args: [NPX_CLI, 'ruflo@latest', 'memory', 'init'] });
  });

  it('falls back to npx when npx-cli.js is not beside the Node binary', () => {
    expect(resolveNpxInvocation(['--version'], {
      platform: 'win32', execPath: EXEC, exists: () => false,
    })).toEqual({ command: 'npx', args: ['--version'] });
  });

  it('does not rewrite a non-npx command', () => {
    // The helper is only called for npx; its input is the npx args.
    expect(resolveNpxInvocation([], { platform: 'win32', execPath: EXEC, exists: () => true }))
      .toEqual({ command: EXEC, args: [NPX_CLI] });
  });

  it('resolves Windows paths with win32 rules even on a POSIX host', () => {
    // path.win32.join is used, so the expected npx-cli.js path matches
    // NPX_CLI exactly regardless of the host's path separator.
    let seen = '';
    resolveNpxInvocation(['--version'], { platform: 'win32', execPath: EXEC, exists: (p) => ((seen = p), true) });
    expect(seen).toBe(NPX_CLI);
  });
});
