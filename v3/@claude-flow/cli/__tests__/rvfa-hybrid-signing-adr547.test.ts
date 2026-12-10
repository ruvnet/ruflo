import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair, RvfaSigner, RvfaVerifier } from '../src/appliance/rvfa-signing.js';
import { generateHybridKeyPair, publicPart } from '../src/crypto/hybrid-sig.js';

function minimalRvfa(): Buffer {
  const header = Buffer.from(JSON.stringify({ name: 'demo', version: '1' }));
  const pre = Buffer.alloc(12);
  pre.write('RVFA', 0, 'ascii'); pre.writeUInt32LE(1, 4); pre.writeUInt32LE(header.length, 8);
  return Buffer.concat([pre, header, Buffer.from('section-bytes'), Buffer.alloc(32, 7)]);
}

describe('ADR-547 phase 3: RVFA hybrid signature', () => {
  it('signs and verifies under both/either; legacy verifiers still pass', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rvfa-h-'));
    const file = join(dir, 'a.rvf');
    await writeFile(file, minimalRvfa());
    const kp = await generateKeyPair();
    const hk = await generateHybridKeyPair(65);
    const meta = await new RvfaSigner(kp.privateKey).signAppliance(file, 'test', hk);
    expect(meta.hybrid?.alg).toBe('ed25519+ml-dsa-65');
    const v = new RvfaVerifier(kp.publicKey);
    expect((await v.verifyAppliance(file)).valid).toBe(true); // old callers unaffected
    expect((await v.verifyAppliance(file, { hybridPublicKey: publicPart(hk), policy: 'both' })).valid).toBe(true);
    const other = await generateHybridKeyPair(65);
    expect((await v.verifyAppliance(file, { hybridPublicKey: publicPart(other), policy: 'both' })).valid).toBe(false);
  });
  it('requires the envelope under "both" and tolerates its absence under "either"', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rvfa-h-'));
    const file = join(dir, 'b.rvf');
    await writeFile(file, minimalRvfa());
    const kp = await generateKeyPair();
    await new RvfaSigner(kp.privateKey).signAppliance(file);
    const hk = await generateHybridKeyPair(65);
    const v = new RvfaVerifier(kp.publicKey);
    expect((await v.verifyAppliance(file, { hybridPublicKey: publicPart(hk), policy: 'both' })).valid).toBe(false);
    expect((await v.verifyAppliance(file, { hybridPublicKey: publicPart(hk), policy: 'either' })).valid).toBe(true);
  });
  it('detects tampering of signed content', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rvfa-h-'));
    const file = join(dir, 'c.rvf');
    await writeFile(file, minimalRvfa());
    const kp = await generateKeyPair(); const hk = await generateHybridKeyPair(65);
    await new RvfaSigner(kp.privateKey).signAppliance(file, undefined, hk);
    const buf = await readFile(file); buf[buf.length - 40] ^= 1; await writeFile(file, buf);
    const v = new RvfaVerifier(kp.publicKey);
    expect((await v.verifyAppliance(file, { hybridPublicKey: publicPart(hk), policy: 'either' })).valid).toBe(false);
  });
});
