/**
 * Hybrid signatures (ADR-547 phase 3): Ed25519 + ML-DSA (FIPS 204).
 *
 * An envelope carries both signatures. `policy: 'either'` (the dual-accept window) accepts a valid
 * Ed25519 signature OR a valid ML-DSA signature; `'both'` (the end state) requires both, so a break of
 * either algorithm alone does not forge a signature. Private keys never leave the caller.
 *
 * @module @claude-flow/cli/crypto/hybrid-sig
 */
import { generateKeyPairSync, sign as edSign, verify as edVerify, createPrivateKey, createPublicKey } from 'node:crypto';

export type MlDsaLevel = 65 | 87; // 87 for CNSA 2.0 alignment
export type VerifyPolicy = 'either' | 'both';

export interface HybridKeyPair {
  level: MlDsaLevel;
  ed25519: { publicKey: Buffer; privateKey: Buffer }; // raw 32-byte public, PKCS#8 DER private
  mldsa: { publicKey: Uint8Array; secretKey: Uint8Array };
}

export interface HybridPublicKey {
  level: MlDsaLevel;
  ed25519: Buffer;
  mldsa: Uint8Array;
}

export interface HybridSignature {
  v: 1;
  alg: `ed25519+ml-dsa-${MlDsaLevel}`;
  ed25519: string; // base64
  mldsa: string; // base64
}

export interface HybridVerifyResult {
  valid: boolean;
  ed25519: boolean;
  mldsa: boolean;
  reason?: string;
}

const DOMAIN = 'ruflo-hybrid-sig-v1';
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

async function mldsa(level: MlDsaLevel) {
  const m = await import('@noble/post-quantum/ml-dsa.js');
  return level === 87 ? m.ml_dsa87 : m.ml_dsa65;
}

function framed(alg: string, message: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(`${DOMAIN}\0${alg}\0`, 'utf8'), Buffer.from(message)]);
}

export async function generateHybridKeyPair(level: MlDsaLevel = 65): Promise<HybridKeyPair> {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const dsa = (await mldsa(level)).keygen();
  return {
    level,
    ed25519: {
      publicKey: Buffer.from(spki.subarray(SPKI_ED25519_PREFIX.length)),
      privateKey: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' })),
    },
    mldsa: { publicKey: dsa.publicKey, secretKey: dsa.secretKey },
  };
}

export function publicPart(kp: HybridKeyPair): HybridPublicKey {
  return { level: kp.level, ed25519: kp.ed25519.publicKey, mldsa: kp.mldsa.publicKey };
}

export async function hybridSign(message: Uint8Array, kp: HybridKeyPair): Promise<HybridSignature> {
  const alg = `ed25519+ml-dsa-${kp.level}` as const;
  const data = framed(alg, message);
  const ed = edSign(null, data, createPrivateKey({ key: kp.ed25519.privateKey, format: 'der', type: 'pkcs8' }));
  const pq = (await mldsa(kp.level)).sign(data, kp.mldsa.secretKey);
  return { v: 1, alg, ed25519: ed.toString('base64'), mldsa: Buffer.from(pq).toString('base64') };
}

export async function hybridVerify(
  message: Uint8Array,
  sig: HybridSignature,
  pub: HybridPublicKey,
  policy: VerifyPolicy = 'both',
): Promise<HybridVerifyResult> {
  const alg = `ed25519+ml-dsa-${pub.level}`;
  if (sig?.v !== 1 || sig.alg !== alg) {
    return { valid: false, ed25519: false, mldsa: false, reason: `unsupported algorithm ${String(sig?.alg)}` };
  }
  const data = framed(alg, message);
  let ed = false;
  let pq = false;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, pub.ed25519]), format: 'der', type: 'spki' });
    ed = edVerify(null, data, key, Buffer.from(sig.ed25519, 'base64'));
  } catch { ed = false; }
  try {
    pq = (await mldsa(pub.level)).verify(Buffer.from(sig.mldsa, 'base64'), data, pub.mldsa);
  } catch { pq = false; }
  const valid = policy === 'both' ? ed && pq : ed || pq;
  return { valid, ed25519: ed, mldsa: pq, reason: valid ? undefined : `policy ${policy} not satisfied` };
}
