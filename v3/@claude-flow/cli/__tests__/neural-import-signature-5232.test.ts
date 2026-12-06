/**
 * #5232: only a successful Ed25519 verifier result may render "Signature
 * Verified: Yes". A signature field alone is metadata, and a verifier
 * exception must block persistence rather than degrade to "skipped".
 */
import { describe, it, expect } from 'vitest';
import { webcrypto } from 'node:crypto';
import { importSignatureLabel, verifyImportSignature } from '../src/commands/neural-import-signature.js';

async function signedImport() {
  const pair = await webcrypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const raw = await webcrypto.subtle.exportKey('raw', pair.publicKey);
  const payload = { patterns: [{ id: 'p1', trigger: 't', action: 'a' }] };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const signature = await webcrypto.subtle.sign('Ed25519', pair.privateKey, bytes);
  return {
    pinataContent: payload,
    signature: Buffer.from(signature).toString('hex'),
    publicKey: `ed25519:${Buffer.from(raw).toString('hex')}`,
  };
}

describe('neural import signature outcome (#5232)', () => {
  it('verifies a real Ed25519 signature and labels only that result Yes', async () => {
    const data = await signedImport();
    expect(await verifyImportSignature(data, true)).toEqual({ outcome: 'verified' });
    expect(importSignatureLabel('verified')).toBe('Yes');
  });

  it('reports tampered data as failed, never as verified or skipped', async () => {
    const data = await signedImport();
    const tampered = { ...data, pinataContent: { patterns: [{ id: 'evil' }] } };
    const check = await verifyImportSignature(tampered, true);
    expect(check.outcome).toBe('failed');
    expect(importSignatureLabel(check.outcome)).not.toBe('Yes');
  });

  it('reports a verifier exception as failed with the error, so the command can stop', async () => {
    const data = await signedImport();
    const check = await verifyImportSignature({ ...data, publicKey: 'ed25519:zz' }, true);
    expect(check.outcome).toBe('failed');
    expect(check.error).toBeTruthy();
  });

  it('distinguishes skipped, missing signature and missing public key without claiming Yes', async () => {
    const data = await signedImport();
    expect(await verifyImportSignature(data, false)).toEqual({ outcome: 'skipped' });
    expect(await verifyImportSignature({ pinataContent: data.pinataContent }, true)).toEqual({ outcome: 'not-present' });
    expect(await verifyImportSignature({ pinataContent: data.pinataContent, signature: data.signature }, true)).toEqual({ outcome: 'missing-key' });
    for (const outcome of ['skipped', 'not-present', 'missing-key'] as const) {
      expect(importSignatureLabel(outcome)).not.toBe('Yes');
    }
  });
});
