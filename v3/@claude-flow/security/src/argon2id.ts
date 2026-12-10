/**
 * Argon2id (RFC 9106) password hashing in PHC string format (ADR-547 phase 5).
 * Defaults meet OWASP's floor (m=64 MiB, t=3, p=1). Pure JS via @noble/hashes (lazy-loaded),
 * so it works on every supported Node without native builds.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';

export interface Argon2Params { m: number; t: number; p: number }
export const ARGON2_DEFAULTS: Argon2Params = { m: 65536, t: 3, p: 1 };

const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

export const isArgon2idHash = (h: string): boolean => PHC.test(h);

async function derive(password: string, salt: Buffer, prm: Argon2Params, len: number): Promise<Buffer> {
  const { argon2idAsync } = await import('@noble/hashes/argon2.js');
  return Buffer.from(await argon2idAsync(password.normalize('NFKC'), salt, { ...prm, dkLen: len }));
}

export async function argon2idHash(password: string, prm: Argon2Params = ARGON2_DEFAULTS): Promise<string> {
  const salt = randomBytes(16);
  const out = await derive(password, salt, prm, 32);
  const b = (x: Buffer) => x.toString('base64').replace(/=+$/, '');
  return `$argon2id$v=19$m=${prm.m},t=${prm.t},p=${prm.p}$${b(salt)}$${b(out)}`;
}

export async function argon2idVerify(password: string, stored: string): Promise<boolean> {
  const m = PHC.exec(stored);
  if (!m) return false;
  const prm = { m: +m[1], t: +m[2], p: +m[3] };
  if (prm.m > 1 << 21 || prm.t > 20 || prm.p > 16) return false; // refuse attacker-chosen DoS parameters
  const salt = Buffer.from(m[4], 'base64');
  const want = Buffer.from(m[5], 'base64');
  const got = await derive(password, salt, prm, want.length);
  return got.length === want.length && timingSafeEqual(got, want);
}

export function argon2idNeedsRehash(stored: string, floor: Argon2Params = ARGON2_DEFAULTS): boolean {
  const m = PHC.exec(stored);
  return !m || +m[1] < floor.m || +m[2] < floor.t || +m[3] < floor.p;
}
