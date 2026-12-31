/**
 * Run another command of this CLI from `init`, in the project directory.
 *
 * On the pinned channel that is the copy already running, started directly, so
 * the project cannot substitute a different one and nothing is downloaded. The
 * latest channel goes through npx, isolated from the project.
 */
import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ourSpec, type ReleaseChannel } from './pinning.js';
import { isolatedNpx } from '../runtime/npx-isolation.js';

/** bin/cli.js of this install: three levels up from dist/src/init, two from src/init. */
function ownCliEntry(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const up of [['..', '..', '..'], ['..', '..']]) {
    const entry = join(here, ...up, 'bin', 'cli.js');
    if (existsSync(entry)) return entry;
  }
  return null;
}

export function runOwnCli(args: string[], channel: ReleaseChannel | undefined, options: ExecFileSyncOptions): void {
  const entry = channel === 'latest' ? null : ownCliEntry();
  const launch = entry
    ? { command: process.execPath, args: [entry, ...args] }
    : isolatedNpx(['-y', ourSpec('@claude-flow/cli', channel), ...args]);
  if (!launch) throw new Error('npx not found');
  execFileSync(launch.command, launch.args, { windowsHide: true, ...options });
}
