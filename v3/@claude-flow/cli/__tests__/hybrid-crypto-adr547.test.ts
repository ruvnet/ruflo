import { describe, it, expect } from 'vitest';
import { generateHybridKeyPair, publicPart, hybridSign, hybridVerify } from '../src/crypto/hybrid-sig.js';
import { generateKemKeyPair, kemPublic, hybridEncapsulate, hybridDecapsulate } from '../src/crypto/hybrid-kem.js';

const msg = Buffer.from('helpers manifest v1');

describe('ADR-547 phase 3 hybrid signatures', () => {
  it('round-trips at ML-DSA-65 and 87 under policy both', async () => {
    for (const level of [65, 87] as const) {
      const kp = await generateHybridKeyPair(level);
      const sig = await hybridSign(msg, kp);
      expect(sig.alg).toBe(`ed25519+ml-dsa-${level}`);
      const r = await hybridVerify(msg, sig, publicPart(kp), 'both');
      expect(r).toMatchObject({ valid: true, ed25519: true, mldsa: true });
    }
  });
  it('rejects a modified message', async () => {
    const kp = await generateHybridKeyPair();
    const sig = await hybridSign(msg, kp);
    expect((await hybridVerify(Buffer.from('other'), sig, publicPart(kp))).valid).toBe(false);
  });
  it('dual-accept: one broken half passes "either" but fails "both"', async () => {
    const kp = await generateHybridKeyPair();
    const sig = await hybridSign(msg, kp);
    const pq = Buffer.from(sig.mldsa, 'base64'); pq[10] ^= 1;
    const bad = { ...sig, mldsa: pq.toString('base64') };
    expect(await hybridVerify(msg, bad, publicPart(kp), 'either')).toMatchObject({ valid: true, ed25519: true, mldsa: false });
    expect((await hybridVerify(msg, bad, publicPart(kp), 'both')).valid).toBe(false);
    const ed = Buffer.from(sig.ed25519, 'base64'); ed[3] ^= 1;
    const bad2 = { ...sig, ed25519: ed.toString('base64') };
    expect((await hybridVerify(msg, bad2, publicPart(kp), 'either')).valid).toBe(true);
    expect((await hybridVerify(msg, bad2, publicPart(kp), 'both')).valid).toBe(false);
  });
  it('rejects another key and a mismatched level', async () => {
    const a = await generateHybridKeyPair(); const b = await generateHybridKeyPair();
    const sig = await hybridSign(msg, a);
    expect((await hybridVerify(msg, sig, publicPart(b))).valid).toBe(false);
    const k87 = await generateHybridKeyPair(87);
    expect((await hybridVerify(msg, sig, publicPart(k87))).valid).toBe(false);
  });
});

describe('ADR-547 phase 4 hybrid KEM', () => {
  it('both sides derive the same 32-byte key (768 and 1024)', async () => {
    for (const level of [768, 1024] as const) {
      const kp = await generateKemKeyPair(level);
      const enc = await hybridEncapsulate(kemPublic(kp));
      expect(enc.x25519Only).toBe(false);
      expect(enc.sessionKey).toHaveLength(32);
      expect((await hybridDecapsulate(kp, enc.ciphertext)).equals(enc.sessionKey)).toBe(true);
    }
  });
  it('falls back to X25519-only and flags it', async () => {
    const kp = await generateKemKeyPair();
    const { mlkem: _drop, ...pub } = kemPublic(kp);
    const enc = await hybridEncapsulate(pub);
    expect(enc.x25519Only).toBe(true);
    expect((await hybridDecapsulate(kp, enc.ciphertext)).equals(enc.sessionKey)).toBe(true);
  });
  it('a tampered ML-KEM ciphertext yields a different key', async () => {
    const kp = await generateKemKeyPair();
    const enc = await hybridEncapsulate(kemPublic(kp));
    const ct = new Uint8Array(enc.ciphertext.mlkem!); ct[5] ^= 1;
    const k = await hybridDecapsulate(kp, { ...enc.ciphertext, mlkem: ct });
    expect(k.equals(enc.sessionKey)).toBe(false);
  });
  it('different encapsulations give different keys', async () => {
    const kp = await generateKemKeyPair();
    const a = await hybridEncapsulate(kemPublic(kp)); const b = await hybridEncapsulate(kemPublic(kp));
    expect(a.sessionKey.equals(b.sessionKey)).toBe(false);
  });
});

import { createFederationKem } from '../src/crypto/federation-kem.js';
describe('ADR-547 phase 4: federation adapter', () => {
  it('offer -> encapsulate -> decapsulate agree through the wire encoding', async () => {
    const k = createFederationKem({ level: 1024 });
    const { offer, state } = await k.generate();
    const { ciphertext, sessionKey } = await k.encapsulate(offer);
    expect((await k.decapsulate(state, ciphertext)).equals(sessionKey)).toBe(true);
  });
  it('rejects an unsupported level in an offer', async () => {
    const k = createFederationKem();
    await expect(k.encapsulate(JSON.stringify({ l: 512, x: '', m: '' }))).rejects.toThrow(/unsupported/);
  });
});
