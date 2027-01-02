/**
 * Restricted-permission file helpers.
 *
 * audit_1776853149979: session/memory/terminal stores were written with the
 * process umask, which on most macOS/Linux setups leaves them world-readable
 * (mode 0644). They contain conversation snapshots, agent prompts, and
 * terminal command history — anyone else on the host can read them.
 *
 * These helpers write atomically and force mode 0600 (files) / 0700 (dirs).
 * chmod fails silently on Windows, where POSIX modes don't apply — that's
 * fine, the OS-level ACL surface there is different.
 *
 * ADR-096 Phase 2: optional opt-in encryption-at-rest. When the caller
 * passes `encrypt: true` AND the env-gated vault is enabled, payloads are
 * AES-256-GCM-encrypted before hitting disk. Reads use the magic-byte
 * sniff so legacy plaintext files keep working unchanged during the
 * incremental migration.
 */

import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  decryptBuffer,
  encryptBuffer,
  getKey,
  isEncryptedBlob,
  isEncryptionEnabled,
  hasVaultMagic,
} from './encryption/vault.js';

/**
 * Crash-safe atomic file write (issue #2584).
 *
 * A plain `writeFileSync(dbPath, db.export())` of a large sql.js image is NOT
 * crash-safe: a kill/OOM mid-write — or a second process rewriting the same
 * path concurrently — leaves a half-written image, and reopening it yields
 * `database disk image is malformed`. The corruption window scales with file
 * size, so a 185 MB monolithic flush is especially exposed.
 *
 * This writes to a unique temp sibling, fsyncs the bytes to disk, then
 * `rename()`s over the target. rename() is atomic on POSIX within one
 * filesystem, so a reader/reopen sees either the old complete image or the new
 * complete image — never a torn one. The directory entry is best-effort fsynced
 * so the rename itself survives a crash. On any failure the temp file is
 * removed and the original is left untouched.
 */
export function writeFileAtomic(
  path: string,
  data: Buffer,
  opts: { mode?: number } = {},
): void {
  const mode = opts.mode ?? 0o600;
  const dir = dirname(path);
  const tmp = join(
    dir,
    `.${basename(path)}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(tmp, 'wx', mode);
    // writeSync may write fewer bytes than asked (#4888). Loop until every byte
    // is on the temp file, or rename() would publish a truncated image.
    let written = 0;
    while (written < data.length) {
      const n = writeSync(fd, data, written, data.length - written, written);
      if (n <= 0) throw new Error(`writeFileAtomic: write made no progress at byte ${written} of ${data.length}`);
      written += n;
    }
    fsyncSync(fd); // durability: force bytes to disk BEFORE the rename
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path); // atomic swap — readers never see a torn image
    try {
      chmodSync(path, mode);
    } catch {
      // Windows / FS without POSIX modes — silently skip.
    }
    // Best-effort: fsync the directory so the rename survives a power loss.
    try {
      const dfd = openSync(dir, 'r');
      try {
        fsyncSync(dfd);
      } finally {
        closeSync(dfd);
      }
    } catch {
      // Directory fsync unsupported (e.g. Windows) — the rename is still atomic.
    }
  } catch (e) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* temp never created / already gone */
    }
    throw e;
  }
}

/**
 * Create a directory tree with mode 0700 (owner-only). No-op if exists.
 * Uses recursive: true so missing parents are created with the same mode.
 */
export function mkdirRestricted(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

/**
 * Options for writeFileRestricted. Object form so we can grow the API
 * without churning every call site.
 */
export interface WriteOptions {
  /** Buffer encoding when `data` is a string. Ignored for Buffer payloads. */
  encoding?: BufferEncoding;
  /**
   * If true AND encryption is globally enabled (CLAUDE_FLOW_ENCRYPT_AT_REST),
   * encrypt the payload with AES-256-GCM before writing. If encryption is
   * NOT enabled, this flag is silently ignored — the legacy plaintext path
   * runs unchanged. Default: false.
   */
  encrypt?: boolean;
}

/**
 * Write a file and tighten its permissions to mode 0600 (owner read/write).
 *
 * Two call signatures, both supported (the legacy positional one keeps
 * existing call sites working without churn):
 *
 *   writeFileRestricted(path, data)                      // plaintext, utf-8
 *   writeFileRestricted(path, data, 'utf-8')             // legacy: encoding only
 *   writeFileRestricted(path, data, { encrypt: true })   // opt-in encryption
 */
export function writeFileRestricted(
  path: string,
  data: string | Buffer,
  optsOrEncoding: BufferEncoding | WriteOptions = 'utf-8',
): void {
  const opts: WriteOptions =
    typeof optsOrEncoding === 'string'
      ? { encoding: optsOrEncoding }
      : optsOrEncoding;
  const encoding = opts.encoding ?? 'utf-8';

  let payload: string | Buffer = data;
  if (opts.encrypt && isEncryptionEnabled()) {
    const plaintext = Buffer.isBuffer(data) ? data : Buffer.from(data, encoding);
    payload = encryptBuffer(plaintext, getKey());
  }

  // Atomic write (temp → fsync → rename) so a torn/concurrent flush can never
  // leave a half-written file — the failure mode behind issue #2584. Buffers go
  // straight through; strings are encoded first (default utf-8).
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, encoding);
  writeFileAtomic(path, buf, { mode: 0o600 });
}

/**
 * The at-rest format of an existing database file: `true` = RFE1-encrypted,
 * `false` = plaintext, `null` = missing or unreadable (nothing to preserve).
 * Reads four bytes only.
 */
export function existingFileIsEncrypted(path: string): boolean | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(4);
    const n = readSync(fd, head, 0, 4, 0);
    if (n < 4) return null;
    return hasVaultMagic(head);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

/**
 * The file a database write should land on (#5664).
 *
 * writeFileAtomic renames a temp file over its target, so writing to a symlink
 * replaced the link with a regular file: from then on the link and its target
 * were two separate stores, and both reported every save as a success.
 *
 * A link whose target is an existing SQLite image (plain or RFE1-encrypted), or
 * an empty regular file, resolves to that target, so the write updates the
 * shared file and the link survives. Any other link is refused rather than
 * followed: a dangling link, or one pointing at a file that is not a database,
 * would otherwise have that file overwritten with a database image.
 * A path that is not a link, or does not exist yet, is returned unchanged.
 */
export function resolveDbWriteTarget(path: string): string {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return path;
  }
  if (!st.isSymbolicLink()) return path;
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new Error(`memory database ${path} is a symlink to a missing file; refusing to write through it`);
  }
  let target;
  try {
    target = lstatSync(real);
  } catch {
    throw new Error(`memory database ${path} is a symlink to a missing file; refusing to write through it`);
  }
  if (!target.isFile()) {
    throw new Error(`memory database ${path} is a symlink to something other than a regular file; refusing to write through it`);
  }
  if (target.size === 0) return real;
  let fd: number | undefined;
  try {
    fd = openSync(real, 'r');
    const head = Buffer.alloc(SQLITE_MAGIC.length);
    const n = readSync(fd, head, 0, head.length, 0);
    if ((n === head.length && head.equals(SQLITE_MAGIC)) || (n >= 4 && hasVaultMagic(head.subarray(0, 4)))) return real;
  } catch {
    // fall through to the refusal below
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
  throw new Error(`memory database ${path} is a symlink to a file that is not a memory database; refusing to overwrite it`);
}

/**
 * Write a whole-file database image back in the format it was read in (#4057).
 *
 * A read-modify-write of a database image (sql.js loads the file, mutates it,
 * exports it) must not change what the file IS. With encryption at rest on, a
 * plain `{ encrypt: true }` write turned a plaintext native SQLite store into
 * an RFE1 blob that the native bridge and every SQLite reader then rejected,
 * while the command reported success. And the reverse, a plain
 * `writeFileAtomic` of a decrypted image, silently downgraded an encrypted
 * store to plaintext.
 *
 *   existing file RFE1      -> RFE1 (encrypted)
 *   existing file plaintext -> plaintext
 *   no existing file        -> `encrypt` (default true: the env gate decides)
 *   `encrypt: false`        -> plaintext, always (explicit caller choice)
 */
export function writeDbImagePreservingFormat(
  path: string,
  data: Uint8Array | Buffer,
  opts: { encrypt?: boolean } = {},
): void {
  const target = resolveDbWriteTarget(path);
  const requested = opts.encrypt ?? true;
  const existing = existingFileIsEncrypted(target);
  const encrypt = requested === false ? false : (existing ?? requested);
  writeFileRestricted(target, Buffer.isBuffer(data) ? data : Buffer.from(data), { encrypt });
}

/**
 * Read a file and transparently decrypt if it carries the RFE1 magic.
 *
 * Returns a string when the caller asks for one (default utf-8). Returns
 * a Buffer when `encoding` is null. This matches Node's readFileSync
 * shape so the function is a near-drop-in replacement.
 *
 * Migration semantics:
 *   - If the file IS encrypted, decrypt and return.
 *   - If the file is NOT encrypted, return its raw bytes (string-decoded
 *     under `encoding` if requested).
 *
 * That means a reader can be migrated *first*, before its writer flips
 * `encrypt: true`, without breaking on the legacy plaintext path.
 */
export function readFileMaybeEncrypted(
  path: string,
  encoding?: BufferEncoding,
): string;
export function readFileMaybeEncrypted(
  path: string,
  encoding: null,
): Buffer;
export function readFileMaybeEncrypted(
  path: string,
  encoding: BufferEncoding | null = 'utf-8',
): string | Buffer {
  const raw = readFileSync(path);
  let plain: Buffer;
  if (isEncryptedBlob(raw)) {
    // 'decrypt': the blob on disk is RFE1-encrypted but the enable flag may
    // be unset (e.g. store restored from another machine) — see #3212.
    plain = decryptBuffer(raw, getKey('decrypt'));
  } else {
    plain = raw;
  }
  return encoding === null ? plain : plain.toString(encoding);
}
