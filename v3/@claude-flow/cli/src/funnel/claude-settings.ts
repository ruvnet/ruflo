/**
 * Read, back up and write ~/.claude/settings.json for the commands that add
 * ruflo entries to it: `ruflo spinner` (ADR-318) and `ruflo announcements`
 * (ADR-319).
 *
 * That file holds the user's whole Claude Code configuration (permissions,
 * hooks, env, MCP servers), and the first-run hook runs `enable --yes`
 * unprompted. Both commands used to read a file that does not parse (a
 * comment, a trailing comma) as `{}` and then replace it with ruflo's key
 * alone, taking no backup. Only a missing or blank file counts as empty here;
 * anything else unreadable is refused.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CommandResult } from '../types.js';
import { output } from '../output.js';

export const CLAUDE_SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json');

export type SettingsRead<T> =
  | { ok: true; data: T; raw: string | null }
  | { ok: false; reason: string };

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const unreadable = (e: unknown) => `it could not be read (${(e as Error).message})`;

export function readClaudeSettings<T extends object>(): SettingsRead<T> {
  let raw: string;
  try {
    raw = fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf-8');
  } catch (e) {
    return isMissing(e) ? { ok: true, data: {} as T, raw: null } : { ok: false, reason: unreadable(e) };
  }
  const text = raw.replace(/^﻿/, ''); // Windows editors may save a BOM
  if (text.trim() === '') return { ok: true, data: {} as T, raw };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { ok: false, reason: `it is not valid JSON (${(e as Error).message})` };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, reason: 'its top level is not a JSON object' };
  }
  return { ok: true, data: data as T, raw };
}

export function refuseUnreadableSettings(reason: string): CommandResult {
  output.printError(`Not changing ${CLAUDE_SETTINGS_PATH}: ${reason}. Fix the file or move it aside, then re-run.`);
  return { success: false, data: { settingsUnreadable: reason } };
}

/** Never overwrites an earlier backup, even one taken in the same millisecond. */
export function backupClaudeSettings(raw: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  for (let n = 0; ; n++) {
    const backupPath = `${CLAUDE_SETTINGS_PATH}.bak-${ts}${n ? `-${n}` : ''}`;
    try {
      fs.writeFileSync(backupPath, raw, { encoding: 'utf-8', flag: 'wx' });
      return backupPath;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

/**
 * Back up the current bytes before `reset` overwrites them, whether or not
 * they parse: a file that does not parse is exactly the one a user resets.
 */
export function backupCurrentSettingsBytes(): { ok: true; kept: string | null } | { ok: false; reason: string } {
  try {
    return { ok: true, kept: backupClaudeSettings(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf-8')) };
  } catch (e) {
    return isMissing(e) ? { ok: true, kept: null } : { ok: false, reason: unreadable(e) };
  }
}

export function findMostRecentSettingsBackup(): string | null {
  try {
    const dir = path.dirname(CLAUDE_SETTINGS_PATH);
    const base = path.basename(CLAUDE_SETTINGS_PATH);
    const entries = fs.readdirSync(dir)
      .filter(f => f.startsWith(base + '.bak-'))
      .sort()
      .reverse();
    return entries.length > 0 ? path.join(dir, entries[0]) : null;
  } catch { return null; }
}

export function writeClaudeSettings(data: object): void {
  // Ensure the .claude directory exists (fresh install case).
  fs.mkdirSync(path.dirname(CLAUDE_SETTINGS_PATH), { recursive: true });
  // Atomic write: write to sibling temp file, rename over.
  const tmp = CLAUDE_SETTINGS_PATH + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  fs.renameSync(tmp, CLAUDE_SETTINGS_PATH);
}
