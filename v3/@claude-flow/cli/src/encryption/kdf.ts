/**
 * Passphrase + subkey derivation (ADR-547).
 *
 * - scrypt at N=2^17, r=8, p=1 (OWASP minimum for scrypt; Node 22 has no
 *   Argon2). maxmem is raised because 128*N*r = 128 MiB sits right at
 *   Node's 32 MiB default ceiling.
 * - HKDF-SHA256 (RFC 5869 / NIST SP 800-56C) for key separation, so the
 *   master key is never used directly as a cipher key.
 */

import { hkdfSync, scryptSync } from 'node:crypto';

export const SCRYPT_PARAMS = Object.freeze({ N: 131072, r: 8, p: 1 });
export const SCRYPT_LEGACY_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });
export const SCRYPT_SALT_LEN = 32;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

export interface ScryptParams { N: number; r: number; p: number }

export function deriveKeyFromPassphrase(
  passphrase: string,
  salt: Buffer,
  params: ScryptParams = SCRYPT_PARAMS,
  keyLen = 32,
): Buffer {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new TypeError('deriveKeyFromPassphrase: passphrase must be a non-empty string');
  }
  if (!Buffer.isBuffer(salt) || salt.length < 16) {
    throw new TypeError('deriveKeyFromPassphrase: salt must be a Buffer of >= 16 bytes');
  }
  return scryptSync(passphrase.normalize('NFKC'), salt, keyLen, { ...params, maxmem: SCRYPT_MAXMEM });
}

/** HKDF-SHA256 with a fixed domain-separation salt; `info` names the purpose. */
export function hkdf(key: Buffer, info: string, len = 32): Buffer {
  return Buffer.from(hkdfSync('sha256', key, Buffer.from('ruflo-kdf-v1'), Buffer.from(info), len));
}
