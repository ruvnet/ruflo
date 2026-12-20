/**
 * `auth.json` persistence — atomic tmp+rename, 0600, under ~/.ruflo (ADR-306).
 * Reuses the exact same primitives `proxy-config.toml`'s consent mirror and
 * every other funnel state file already use (src/funnel/state.ts).
 */

import { readStateJson, writeStateJson, deleteStateFile } from '../funnel/state.js';
import type { AuthFile, ProfileAuthState } from './types.js';

const AUTH_FILE = 'auth.json';
export const DEFAULT_PROFILE = 'default';

/**
 * Profile names become object keys in auth.json and OS-keychain account
 * names, so they are limited to a plain identifier: this also rules out
 * `__proto__`, `constructor` and other names that collide with built-ins.
 */
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export class InvalidProfileNameError extends Error {
  constructor(name: string) {
    super(
      `invalid profile name ${JSON.stringify(name)} — use 1-64 letters, digits, "-" or "_", starting with a letter or digit`,
    );
    this.name = 'InvalidProfileNameError';
  }
}

export class AuthStateWriteError extends Error {
  constructor() {
    super('could not write ~/.ruflo/auth.json — check that the directory exists and is writable');
    this.name = 'AuthStateWriteError';
  }
}

export function isValidProfileName(name: unknown): name is string {
  return typeof name === 'string' && PROFILE_NAME_RE.test(name) && !RESERVED_NAMES.has(name);
}

export function assertValidProfileName(name: unknown): asserts name is string {
  if (!isValidProfileName(name)) throw new InvalidProfileNameError(String(name));
}

function emptyAuthFile(): AuthFile {
  return { schemaVersion: 1, defaultProfile: DEFAULT_PROFILE, profiles: Object.create(null) };
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function readAuthFile(): AuthFile {
  const file = readStateJson<AuthFile>(AUTH_FILE);
  if (!file || typeof file !== 'object' || !file.profiles || typeof file.profiles !== 'object') {
    return emptyAuthFile();
  }
  // Copy into a prototype-less map. Names written before validation existed
  // are kept (dropping them would delete them on the next write); only
  // names that collide with built-ins are skipped.
  const profiles: Record<string, ProfileAuthState> = Object.create(null);
  for (const [name, state] of Object.entries(file.profiles)) {
    if (!RESERVED_NAMES.has(name) && state && typeof state === 'object') profiles[name] = state;
  }
  const defaultProfile =
    typeof file.defaultProfile === 'string' && !RESERVED_NAMES.has(file.defaultProfile)
      ? file.defaultProfile
      : DEFAULT_PROFILE;
  return { schemaVersion: 1, defaultProfile, profiles };
}

function writeAuthFile(file: AuthFile): void {
  if (!writeStateJson(AUTH_FILE, file)) throw new AuthStateWriteError();
}

export function getProfile(name?: string): ProfileAuthState | null {
  const file = readAuthFile();
  const key = name ?? file.defaultProfile;
  return hasOwn(file.profiles, key) ? file.profiles[key] : null;
}

export function listProfiles(): { defaultProfile: string; profiles: ProfileAuthState[] } {
  const file = readAuthFile();
  return { defaultProfile: file.defaultProfile, profiles: Object.values(file.profiles) };
}

/** Writes/overwrites a profile. The first profile ever written becomes the default. */
export function setProfile(name: string, state: ProfileAuthState, makeDefault = false): void {
  const file = readAuthFile();
  // New profiles must have a valid name; an existing one written before this
  // rule (never a reserved name, see readAuthFile) can still be updated.
  if (!hasOwn(file.profiles, name)) assertValidProfileName(name);
  const isFirst = Object.keys(file.profiles).length === 0;
  file.profiles[name] = state;
  if (makeDefault || isFirst) file.defaultProfile = name;
  writeAuthFile(file);
}

export function removeProfile(name: string): boolean {
  const file = readAuthFile();
  if (!hasOwn(file.profiles, name)) return false;
  delete file.profiles[name];
  if (file.defaultProfile === name) {
    const remaining = Object.keys(file.profiles);
    file.defaultProfile = remaining[0] ?? DEFAULT_PROFILE;
  }
  writeAuthFile(file);
  return true;
}

/** `auth logout --all` — forgets every profile. */
export function clearAllProfiles(): void {
  deleteStateFile(AUTH_FILE);
}
