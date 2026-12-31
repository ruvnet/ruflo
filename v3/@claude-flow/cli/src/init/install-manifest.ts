/**
 * Install manifest (#5270).
 *
 * `init` records every file it writes into a project as a project-relative
 * POSIX path plus the SHA-256 of the bytes it wrote, in
 * `.claude-flow/install-manifest.json`. `cleanup` reads it back so it can
 * remove exactly the files ruflo put there and still holds unmodified, and
 * keep everything else (#1557: a user's own agents, skills and commands).
 *
 * Recording happens at the write site: each copy/write in the init executor
 * calls `recordInstalledFile` with the destination it just wrote. Nothing is
 * derived from walking a destination directory, which after `--force` would
 * claim the user's own files as ruflo's.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isProjectWritePathSafe } from './project-write-guard.js';

export const INSTALL_MANIFEST_PATH = '.claude-flow/install-manifest.json';
export const INSTALL_MANIFEST_VERSION = 1;

export interface InstallManifestEntry {
  /** Project-relative POSIX path. */
  path: string;
  /** Hex SHA-256 of the bytes init wrote. */
  sha256: string;
}

export interface InstallManifest {
  version: 1;
  cliVersion: string;
  createdAt: string;
  updatedAt?: string;
  /** Files ruflo wrote whole; cleanup may delete each one while its hash still matches. */
  files: InstallManifestEntry[];
  /**
   * Shared config files (`.mcp.json`, `.claude/settings.json`) that did not
   * exist before init created them. They are never deleted by hash: cleanup
   * strips ruflo's entries and deletes the file only if nothing else is left.
   */
  createdConfigFiles?: string[];
}

export function sha256File(absPath: string): string {
  return createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

function toProjectPath(root: string, absPath: string): string | null {
  const rel = path.relative(root, path.resolve(absPath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/** Collects what one init/upgrade run writes into one project. */
export class InstallManifestRecorder {
  readonly root: string;
  private readonly files = new Map<string, string>();
  private readonly createdConfig = new Set<string>();
  depth = 1;

  constructor(targetDir: string) {
    this.root = path.resolve(targetDir);
  }

  recordFile(absPath: string): void {
    const rel = toProjectPath(this.root, absPath);
    if (!rel) return;
    try {
      const stat = fs.lstatSync(absPath);
      if (!stat.isFile()) return;
      this.files.set(rel, sha256File(absPath));
    } catch { /* unreadable: leave it out, cleanup then keeps it */ }
  }

  markCreatedConfig(absPath: string): void {
    const rel = toProjectPath(this.root, absPath);
    if (rel) this.createdConfig.add(rel);
  }

  /**
   * Merge this run into the manifest on disk. Entries from earlier runs are
   * kept (a second init that skips existing files must not erase ownership);
   * entries this run rewrote get their new hash.
   */
  write(cliVersion: string): void {
    if (this.files.size === 0 && this.createdConfig.size === 0) return;
    const existing = readInstallManifest(this.root);
    const now = new Date().toISOString();
    const files = new Map<string, string>();
    for (const entry of existing?.files ?? []) files.set(entry.path, entry.sha256);
    for (const [rel, hash] of this.files) files.set(rel, hash);
    const createdConfig = new Set([...(existing?.createdConfigFiles ?? []), ...this.createdConfig]);

    const manifest: InstallManifest = {
      version: INSTALL_MANIFEST_VERSION,
      cliVersion,
      createdAt: existing?.createdAt ?? now,
      ...(existing ? { updatedAt: now } : {}),
      files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([p, sha256]) => ({ path: p, sha256 })),
      ...(createdConfig.size > 0 ? { createdConfigFiles: [...createdConfig].sort() } : {}),
    };
    const target = path.join(this.root, ...INSTALL_MANIFEST_PATH.split('/'));
    try {
      // The manifest is written even after a failed run; never through a link out of the project.
      if (!isProjectWritePathSafe(this.root, target)) return;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
    } catch { /* best-effort: a missing manifest only makes cleanup more conservative */ }
  }
}

const active = new Map<string, InstallManifestRecorder>();

/**
 * Start recording writes into `targetDir`. Nested calls for the same project
 * (`executeUpgradeWithMissing` -> `executeUpgrade`) share one recorder; the
 * manifest is written when the outermost call ends.
 */
export function beginInstallRecording(targetDir: string): InstallManifestRecorder {
  const root = path.resolve(targetDir);
  const current = active.get(root);
  if (current) {
    current.depth++;
    return current;
  }
  const recorder = new InstallManifestRecorder(root);
  active.set(root, recorder);
  return recorder;
}

export function endInstallRecording(recorder: InstallManifestRecorder, cliVersion: string): void {
  recorder.depth--;
  if (recorder.depth > 0) return;
  active.delete(recorder.root);
  recorder.write(cliVersion);
}

function recorderFor(absPath: string): InstallManifestRecorder | undefined {
  const resolved = path.resolve(absPath);
  for (const recorder of active.values()) {
    if (toProjectPath(recorder.root, resolved)) return recorder;
  }
  return undefined;
}

/** Record a file the init executor has just written whole. No-op outside a recording. */
export function recordInstalledFile(absPath: string): void {
  recorderFor(absPath)?.recordFile(absPath);
}

/** Record a shared config file (`.mcp.json`, settings) that init created because none existed. */
export function recordCreatedConfigFile(absPath: string): void {
  recorderFor(absPath)?.markCreatedConfig(absPath);
}

function isEntry(value: unknown): value is InstallManifestEntry {
  const v = value as InstallManifestEntry | null;
  return !!v && typeof v.path === 'string' && typeof v.sha256 === 'string' && /^[0-9a-f]{64}$/.test(v.sha256);
}

/**
 * Read the manifest. Shape-checks it, but the paths inside are still
 * untrusted: cleanup validates each one before any delete.
 */
export function readInstallManifest(targetDir: string): InstallManifest | null {
  const file = path.join(path.resolve(targetDir), ...INSTALL_MANIFEST_PATH.split('/'));
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<InstallManifest>;
    if (!raw || raw.version !== INSTALL_MANIFEST_VERSION || !Array.isArray(raw.files)) return null;
    return {
      version: INSTALL_MANIFEST_VERSION,
      cliVersion: typeof raw.cliVersion === 'string' ? raw.cliVersion : 'unknown',
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
      ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
      files: raw.files.filter(isEntry),
      createdConfigFiles: Array.isArray(raw.createdConfigFiles)
        ? raw.createdConfigFiles.filter((p): p is string => typeof p === 'string')
        : [],
    };
  } catch {
    return null;
  }
}
