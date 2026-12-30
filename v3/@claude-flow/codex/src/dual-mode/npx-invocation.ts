/**
 * #5257: on Windows, `npx` is a `.cmd` wrapper, and Node's `spawn` without a
 * shell cannot execute it (`spawn npx ENOENT`). Resolve npm's own
 * `npx-cli.js` and run it with the current Node binary instead, keeping
 * separate arguments (no shell, no quoting).
 *
 * Only `npx` is rewritten. Other commands keep their existing invocation.
 */
import { existsSync } from 'node:fs';
import * as path from 'node:path';

export interface NpxInvocation {
  command: string;
  args: string[];
}

export interface NpxResolveOptions {
  platform?: NodeJS.Platform;
  execPath?: string;
  exists?: (path: string) => boolean;
}

/**
 * The command and args to spawn for an `npx` call on this platform.
 *
 * On non-Windows platforms, or when npm's `npx-cli.js` is not beside the Node
 * binary, returns the original `npx` invocation so behavior is unchanged.
 * Paths follow the *target* platform, not the host: `platform: 'win32'` must
 * resolve like Windows even when the caller runs on Linux (tests, CI).
 */
export function resolveNpxInvocation(args: readonly string[], options: NpxResolveOptions = {}): NpxInvocation {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const exists = options.exists ?? existsSync;
  const original = { command: 'npx', args: [...args] };
  if (platform !== 'win32') return original;

  const npxCli = path.win32.join(path.win32.dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  if (!exists(npxCli)) return original;
  return { command: execPath, args: [npxCli, ...args] };
}
