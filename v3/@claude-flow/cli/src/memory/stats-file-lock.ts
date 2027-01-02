import {
  closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';

/**
 * Lock for the learning files (patterns.json, stats.json): a directory
 * `<file>.lock` created with mkdir, holding `owner.json` that names its owner.
 *
 * A process killed while it holds the lock leaves the directory behind (#5724).
 * A waiter takes such a lock over only when its owner is provably gone:
 *  - owner.json names a process on this host, kernel boot and PID namespace,
 *    and `process.kill(pid, 0)` answers ESRCH; or
 *  - there is no owner record (ruflo before #5724, or a crash between mkdir
 *    and writing owner.json) and the empty directory is older than
 *    OWNERLESS_GRACE_MS. A current owner writes its record right after mkdir,
 *    so an ownerless lock older than that is not a writer that is still starting.
 * A live owner is never evicted, however long it has been paused, and an owner
 * from another host or namespace (whose pid cannot be probed) is never stolen.
 */
const OWNER_FILE = 'owner.json';
const OWNER_MAX_BYTES = 1_024;
const WAIT_MS = 1_000;
export const OWNERLESS_GRACE_MS = 30_000;

// Linux PID namespace and boot id, as in policy-runtime.ts: a pid identifies a
// process only inside the namespace and boot that recorded it.
const PID_NAMESPACE = (() => {
  try { return readlinkSync('/proc/self/ns/pid'); } catch { return undefined; }
})();
const BOOT_ID = (() => {
  try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return undefined; }
})();

interface LockOwner {
  pid: number; host: string; platform: string; pidns?: string; boot?: string; nonce: string; acquiredAt: number;
}

/** What a waiter found at the lock path. `fingerprint` identifies that exact lock. */
interface LockState { stale: boolean; fingerprint: string; detail: string }

/**
 * Locks that timed out in this process, with the lock seen then. While the same
 * lock is still there, later calls fail at once instead of waiting again.
 */
const stuckLocks = new Map<string, string>();

function ownerRecord(): LockOwner {
  return {
    pid: process.pid, host: hostname(), platform: process.platform,
    pidns: PID_NAMESPACE, boot: BOOT_ID, nonce: randomUUID(), acquiredAt: Date.now(),
  };
}

/** Only ESRCH means dead: EPERM (another user's process) means alive. */
function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

/** Reads a small regular file without following a symlink; undefined if absent. */
function readSmallFile(path: string): { text: string; mtimeMs: number } | undefined {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > OWNER_MAX_BYTES) throw Object.assign(new Error('not an owner record'), { code: 'EBADOWNER' });
    const buffer = Buffer.alloc(OWNER_MAX_BYTES);
    return { text: buffer.toString('utf8', 0, readSync(fd, buffer, 0, OWNER_MAX_BYTES, 0)), mtimeMs: stat.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

/** Judges an owner record (of a lock or of the reclaim guard). */
function judgeOwner(text: string, mtimeMs: number): LockState {
  let owner: Partial<LockOwner> | null = null;
  try { owner = JSON.parse(text) as Partial<LockOwner>; } catch { /* torn or foreign record */ }
  if (!owner || typeof owner !== 'object' || typeof owner.pid !== 'number') {
    // Written in one small write right after creation; unreadable only if that write was cut short.
    const stale = Date.now() - mtimeMs >= OWNERLESS_GRACE_MS;
    return { stale, fingerprint: text, detail: 'owner record is unreadable' };
  }
  const { pid } = owner;
  const local = owner.host === hostname() && owner.platform === process.platform
    && owner.pidns === PID_NAMESPACE && owner.boot === BOOT_ID
    // Without /proc, one Linux boot or PID namespace cannot be told from another.
    && !(process.platform === 'linux' && (PID_NAMESPACE === undefined || BOOT_ID === undefined));
  if (!local) return { stale: false, fingerprint: text, detail: `held by pid ${pid} on ${String(owner.host)} (another host or namespace)` };
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || isPidAlive(pid)) {
    return { stale: false, fingerprint: text, detail: `held by running process ${pid}` };
  }
  return { stale: true, fingerprint: text, detail: `its owner, process ${pid}, is no longer running` };
}

/** Inspects the lock directory; undefined when it no longer exists. */
function inspectLock(lock: string): LockState | undefined {
  let stat;
  try { stat = lstatSync(lock); } catch { return undefined; }
  if (!stat.isDirectory()) return { stale: false, fingerprint: 'not-a-directory', detail: 'the lock path is not a directory' };
  let record;
  try { record = readSmallFile(join(lock, OWNER_FILE)); } catch {
    return { stale: false, fingerprint: 'bad-owner', detail: 'the owner record is not a regular file' };
  }
  if (record) return judgeOwner(record.text, record.mtimeMs);
  let entries: string[];
  try { entries = readdirSync(lock); } catch { return undefined; }
  // Anything else inside is not ours: leave it to the operator.
  if (entries.length > 0) return { stale: false, fingerprint: 'foreign', detail: 'the lock directory holds unknown files' };
  const age = Date.now() - stat.mtimeMs;
  return {
    stale: age >= OWNERLESS_GRACE_MS,
    // dev+ino, not mtime: renaming a directory may update its times.
    fingerprint: `ownerless:${stat.dev}:${stat.ino}`,
    detail: `it has no owner record (left by an older ruflo or a crash); recovered once ${OWNERLESS_GRACE_MS / 1000}s old`,
  };
}

/** Takes `<lock>.reclaim` so only one waiter at a time can remove a stale lock. */
function takeReclaimGuard(guard: string): string | undefined {
  const record = JSON.stringify(ownerRecord());
  try {
    writeFileSync(guard, record, { flag: 'wx', mode: 0o600 });
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return undefined;
  }
  // A reclaimer killed inside its few syscalls leaves the guard: apply the same rule to it.
  try {
    const found = readSmallFile(guard);
    if (found && judgeOwner(found.text, found.mtimeMs).stale && readSmallFile(guard)?.text === found.text) unlinkSync(guard);
  } catch { /* leave an unknown guard */ }
  return undefined;
}

/**
 * Removes a stale lock. The lock is renamed aside first (atomic, one winner),
 * then the renamed directory is checked again: if it is not the lock that was
 * judged stale, it is put back.
 */
function reclaimStaleLock(lock: string): void {
  const guard = `${lock}.reclaim`;
  const guardRecord = takeReclaimGuard(guard);
  if (!guardRecord) return;
  try {
    const judged = inspectLock(lock);
    if (!judged?.stale) return;
    const aside = `${lock}.stale-${process.pid}-${randomUUID()}`;
    try { renameSync(lock, aside); } catch { return; }
    const again = inspectLock(aside);
    if (!again?.stale || again.fingerprint !== judged.fingerprint) {
      try { renameSync(aside, lock); } catch {
        console.warn(`[intelligence] A learning lock changed hands during recovery and was left at ${aside}`);
      }
      return;
    }
    try { unlinkSync(join(aside, OWNER_FILE)); } catch { /* ownerless lock */ }
    try { rmdirSync(aside); } catch { /* harmless: the lock path is free */ }
    console.warn(`[intelligence] Recovered learning lock ${lock}: ${judged.detail}`);
  } finally {
    try { if (readSmallFile(guard)?.text === guardRecord) unlinkSync(guard); } catch { /* already gone */ }
  }
}

function lockBusy(lock: string, detail: string): Error {
  return Object.assign(
    new Error(`Learning lock ${lock} is busy (${detail}); nothing was saved. `
      + `If no ruflo process is using this project, remove ${lock}`),
    { code: 'ELOCKED', path: lock },
  );
}

/** mkdir the lock and record its owner. True on success, false if it exists. */
function tryCreate(lock: string, record: string): boolean {
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  }
  try {
    writeFileSync(join(lock, OWNER_FILE), record, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    try { rmdirSync(lock); } catch { /* leave it: it is ownerless and will age out */ }
    throw error;
  }
  return true;
}

function acquire(lock: string, record: string): void {
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + WAIT_MS;
  const seenBefore = stuckLocks.get(lock);
  for (;;) {
    if (tryCreate(lock, record)) { stuckLocks.delete(lock); return; }
    const state = inspectLock(lock);
    if (!state) continue; // released between mkdir and inspect
    if (state.stale) {
      reclaimStaleLock(lock);
      if (!existsSync(lock)) continue;
    } else if (seenBefore !== undefined && state.fingerprint === seenBefore) {
      // Same lock that already made this process wait in full: do not wait again.
      throw lockBusy(lock, state.detail);
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      stuckLocks.set(lock, state.fingerprint);
      throw lockBusy(lock, state.detail);
    }
    Atomics.wait(sleeper, 0, 0, Math.min(10, remaining));
  }
}

/** Removes our lock only if it still carries our record. */
function release(lock: string, record: string): void {
  const found = readSmallFile(join(lock, OWNER_FILE));
  if (found?.text !== record) {
    throw Object.assign(new Error('lock is no longer ours'), { code: 'ENOTOWNER' });
  }
  unlinkSync(join(lock, OWNER_FILE));
  rmdirSync(lock);
}

/**
 * Serialize cooperating local writers of `file`. Throws `ELOCKED` (with the
 * lock path) when another live writer keeps the lock, so callers can report
 * that nothing was saved.
 */
export function withStatsFileLock<T>(file: string, write: (canonicalFile: string) => T): T {
  const canonicalFile = join(realpathSync(dirname(file)), basename(file));
  const lock = `${canonicalFile}.lock`;
  const record = JSON.stringify(ownerRecord());
  acquire(lock, record);
  const onExit = () => {
    try { release(lock, record); } catch { /* abnormal exit: the next waiter recovers it */ }
  };
  process.once('exit', onExit);
  try {
    return write(canonicalFile);
  } finally {
    process.removeListener('exit', onExit);
    try {
      release(lock, record);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code || 'UNKNOWN';
      console.warn(`[intelligence] Could not release learning stats lock at ${lock} (${code}); verify ownership before recovery`);
    }
  }
}
