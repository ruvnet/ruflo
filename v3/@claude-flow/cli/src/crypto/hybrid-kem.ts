/**
 * Hybrid key establishment (ADR-547 phase 4): X25519 + ML-KEM (FIPS 203).
 *
 * The session key is HKDF-SHA256 over both shared secrets, bound to the full transcript (both public
 * values and the ML-KEM ciphertext), so the key stays secret unless BOTH X25519 and ML-KEM are broken.
 * A peer without ML-KEM can still negotiate X25519-only via `x25519Only`, which is reported to the caller
 * so policy can refuse the downgrade.
 *
 * @module @claude-flow/cli/crypto/hybrid-kem
 */
import { generateKeyPairSync, diffieHellman, createPrivateKey, createPublicKey, createHash } from 'node:crypto';
import { hkdf } from '../encryption/kdf.js';

export type KemLevel = 768 | 1024; // 1024 for CNSA 2.0

export interface HybridKemKeyPair {
  level: KemLevel;
  x25519: { publicKey: Buffer; privateKey: Buffer };
  mlkem: { publicKey: Uint8Array; secretKey: Uint8Array };
}
export interface HybridKemPublicKey { level: KemLevel; x25519: Buffer; mlkem?: Uint8Array }
export interface HybridCiphertext { x25519: Buffer; mlkem?: Uint8Array }
export interface Encapsulated { ciphertext: HybridCiphertext; sessionKey: Buffer; x25519Only: boolean }

const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');

async function kem(level: KemLevel) {
  const m = await import('@noble/post-quantum/ml-kem.js');
  return level === 1024 ? m.ml_kem1024 : m.ml_kem768;
}

function x25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    publicKey: Buffer.from(publicKey.export({ type: 'spki', format: 'der' }).subarray(SPKI.length)),
    privateKey: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(PKCS8.length)),
  };
}
function x25519Secret(priv: Buffer, pub: Buffer): Buffer {
  return diffieHellman({
    privateKey: createPrivateKey({ key: Buffer.concat([PKCS8, priv]), format: 'der', type: 'pkcs8' }),
    publicKey: createPublicKey({ key: Buffer.concat([SPKI, pub]), format: 'der', type: 'spki' }),
  });
}
function derive(level: KemLevel, ssX: Buffer, ssK: Uint8Array | null, recipient: HybridKemPublicKey, ct: HybridCiphertext): Buffer {
  const transcript = Buffer.concat([
    Buffer.from(`ruflo-hybrid-kem-v1\0${level}\0${ssK ? 'hybrid' : 'x25519'}\0`),
    recipient.x25519, ct.x25519, Buffer.from(recipient.mlkem ?? []), Buffer.from(ct.mlkem ?? []),
  ]);
  const ikm = Buffer.concat([ssX, Buffer.from(ssK ?? [])]);
  return hkdf(ikm, createHash('sha256').update(transcript).digest('hex'), 32); // hash: HKDF info is capped at 1024 bytes
}

export async function generateKemKeyPair(level: KemLevel = 768): Promise<HybridKemKeyPair> {
  const k = (await kem(level)).keygen();
  return { level, x25519: x25519Pair(), mlkem: { publicKey: k.publicKey, secretKey: k.secretKey } };
}
export const kemPublic = (kp: HybridKemKeyPair): HybridKemPublicKey =>
  ({ level: kp.level, x25519: kp.x25519.publicKey, mlkem: kp.mlkem.publicKey });

export async function hybridEncapsulate(peer: HybridKemPublicKey): Promise<Encapsulated> {
  const eph = x25519Pair();
  const ssX = x25519Secret(eph.privateKey, peer.x25519);
  let ct: HybridCiphertext = { x25519: eph.publicKey };
  let ssK: Uint8Array | null = null;
  if (peer.mlkem) {
    const e = (await kem(peer.level)).encapsulate(peer.mlkem);
    ct = { x25519: eph.publicKey, mlkem: e.cipherText };
    ssK = e.sharedSecret;
  }
  return { ciphertext: ct, sessionKey: derive(peer.level, ssX, ssK, peer, ct), x25519Only: !peer.mlkem };
}

export async function hybridDecapsulate(kp: HybridKemKeyPair, ct: HybridCiphertext): Promise<Buffer> {
  const ssX = x25519Secret(kp.x25519.privateKey, ct.x25519);
  const ssK = ct.mlkem ? (await kem(kp.level)).decapsulate(ct.mlkem, kp.mlkem.secretKey) : null;
  return derive(kp.level, ssX, ssK, ssK ? kemPublic(kp) : { level: kp.level, x25519: kp.x25519.publicKey }, ct);
}
