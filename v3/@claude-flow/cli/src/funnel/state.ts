/**
 * Funnel state storage — user-level JSON files under ~/.ruflo (ADR-302/305).
 *
 * User-level (not project-level) so dismissals, consent, and disclosure
 * persist across projects. Files are written 0600 and never committed.
 * RUFLO_STATE_DIR overrides the directory (tests, unusual $HOME setups).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export function funnelStateDir(): string {
  const override = process.env.RUFLO_STATE_DIR;
  if (override && override.trim()) return override;
  return path.join(os.homedir(), '.ruflo');
}

export function statePath(name: string): string {
  return path.join(funnelStateDir(), name);
}

export function readStateJson<T>(name: string): T | null {
  try {
    const raw = fs.readFileSync(statePath(name), 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function writeStateJson(name: string, value: unknown): boolean {
  try {
    const dir = funnelStateDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // mkdir's mode applies only when it creates the directory. Tighten an
    // existing default ~/.ruflo too (POSIX only: Windows ignores the mode
    // bits, and an RUFLO_STATE_DIR override may be a directory the user
    // shares on purpose).
    if (process.platform !== 'win32' && !process.env.RUFLO_STATE_DIR?.trim()) {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        /* not ours to change */
      }
    }
    const target = statePath(name);
    // Write-then-rename so a crash never leaves a truncated state file. The
    // temp name is unique per write so two processes cannot clobber each
    // other's half-written file.
    const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* never created */ }
      throw e;
    }
    return true;
  } catch {
    return false;
  }
}

export function deleteStateFile(name: string): boolean {
  try {
    fs.unlinkSync(statePath(name));
    return true;
  } catch (err) {
    // Already absent is the requested final state; every other error means
    // the caller must not claim that deletion succeeded.
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}
