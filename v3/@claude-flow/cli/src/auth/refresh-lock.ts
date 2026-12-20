/**
 * Cross-process lock around a profile's refresh (ADR-306).
 *
 * Cognitum rotates refresh tokens with reuse detection: if two ruflo
 * processes (say the MCP server and a CLI command) both read the same
 * refresh token and present it, the second presentation revokes the whole
 * session family. `pendingRefreshes` in client.ts only covers one process;
 * this lock serializes the read-refresh-persist sequence across processes.
 *
 * The lock is an exclusively-created file under the state directory. A lock
 * older than STALE_LOCK_MS is treated as left behind by a crashed process.
 */

import * as fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { statePath } from '../funnel/state.js';

const STALE_LOCK_MS = 60_000;
const ACQUIRE_TIMEOUT_MS = 30_000;
const POLL_MS = 100;

export class RefreshLockTimeoutError extends Error {
  constructor(profile: string) {
    super(`another ruflo process is refreshing the credentials for profile "${profile}" — try again shortly`);
    this.name = 'RefreshLockTimeoutError';
  }
}

function lockPath(profile: string): string {
  const id = createHash('sha256').update(profile).digest('hex').slice(0, 16);
  return statePath(`auth-refresh-${id}.lock`);
}

function tryCreate(path: string, owner: string): boolean {
  try {
    fs.writeFileSync(path, owner, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}

function isStale(path: string): boolean {
  return Date.now() - fs.statSync(path).mtimeMs >= STALE_LOCK_MS;
}

/**
 * Removes a stale lock. The lock is first renamed to a unique name (atomic:
 * only one of several racing processes wins), then checked again; if what
 * was moved turns out to be a fresh lock another process just took, it is
 * put back.
 */
function breakIfStale(path: string): void {
  try {
    if (!isStale(path)) return;
    const moved = `${path}.stale-${process.pid}-${randomUUID()}`;
    fs.renameSync(path, moved);
    if (isStale(moved)) {
      fs.unlinkSync(moved);
      return;
    }
    try {
      fs.linkSync(moved, path);
    } finally {
      fs.unlinkSync(moved);
    }
  } catch {
    /* gone already, or another process got there first: the next create attempt decides */
  }
}

/** Runs `fn` while holding the profile's refresh lock. */
export async function withRefreshLock<T>(
  profile: string,
  fn: () => Promise<T>,
  timeoutMs = ACQUIRE_TIMEOUT_MS,
): Promise<T> {
  const path = lockPath(profile);
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const owner = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + timeoutMs;

  while (!tryCreate(path, owner)) {
    breakIfStale(path);
    if (Date.now() >= deadline) throw new RefreshLockTimeoutError(profile);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }

  try {
    return await fn();
  } finally {
    try {
      if (fs.readFileSync(path, 'utf-8') === owner) fs.unlinkSync(path);
    } catch {
      /* already removed */
    }
  }
}
