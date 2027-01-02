/**
 * `RvfaPatcher.applyPatch` only checked `header.signature` when one was
 * present (`if (opts?.publicKey && header.signature)`), so passing
 * `--public-key` / `publicKey` to verify a patch still applied an unsigned
 * patch without any signature check. Require a signature whenever a
 * verification key is supplied, and keep signed patches working.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RvfaWriter, RvfaReader } from '../src/appliance/rvfa-format.js';
import { RvfaPatcher } from '../src/appliance/rvfa-distribution.js';

const NAME = 'patch-sig-test';
const VERSION = '1.0.0';

function ed25519() {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
}

function makeAppliance(dir: string): { file: string; bytes: Buffer } {
  const writer = new RvfaWriter({ name: NAME, appVersion: VERSION, profile: 'cloud' });
  writer.addSection('kernel', Buffer.from('kernel-original'), { compression: 'none' });
  writer.addSection('runtime', Buffer.from('runtime-original'), { compression: 'none' });
  const bytes = writer.build();
  const file = join(dir, 'app.rvf');
  writeFileSync(file, bytes);
  return { file, bytes };
}

async function makePatch(opts: { privateKey?: Buffer; signedBy?: string } = {}): Promise<Buffer> {
  return RvfaPatcher.createPatch({
    targetName: NAME,
    targetVersion: VERSION,
    sectionId: 'kernel',
    sectionData: Buffer.from('kernel-patched'),
    patchVersion: '1.0.1',
    compression: 'none',
    ...opts,
  });
}

describe('RvfaPatcher.applyPatch signature enforcement', () => {
  let dir: string;
  let file: string;
  let original: Buffer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rvfp-sig-'));
    ({ file, bytes: original } = makeAppliance(dir));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects an unsigned patch when a public key is provided', async () => {
    const keys = ed25519();
    const patch = await makePatch();

    const result = await RvfaPatcher.applyPatch(file, patch, {
      publicKey: keys.publicKey as Buffer,
      backup: false,
    });

    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toMatch(/not signed|signature/i);
    expect(readFileSync(file).equals(original)).toBe(true);
    expect(existsSync(`${file}.bak`)).toBe(false);
  });

  it('applies a signed patch verified with the matching public key', async () => {
    const keys = ed25519();
    const patch = await makePatch({ privateKey: keys.privateKey as Buffer, signedBy: 'publisher' });

    const result = await RvfaPatcher.applyPatch(file, patch, {
      publicKey: keys.publicKey as Buffer,
      backup: false,
    });

    expect(result).toMatchObject({ success: true, patchedSection: 'kernel' });
    const reader = RvfaReader.fromBuffer(readFileSync(file));
    expect(reader.extractSection('kernel').toString()).toBe('kernel-patched');
    expect(reader.extractSection('runtime').toString()).toBe('runtime-original');
  });

  it('rejects a signed patch verified with a different public key', async () => {
    const signer = ed25519();
    const other = ed25519();
    const patch = await makePatch({ privateKey: signer.privateKey as Buffer, signedBy: 'publisher' });

    const result = await RvfaPatcher.applyPatch(file, patch, {
      publicKey: other.publicKey as Buffer,
      backup: false,
    });

    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toMatch(/signature verification failed/i);
    expect(readFileSync(file).equals(original)).toBe(true);
  });

  it('rejects a signed patch whose signature bytes were tampered with', async () => {
    const keys = ed25519();
    const patch = await makePatch({ privateKey: keys.privateKey as Buffer, signedBy: 'publisher' });
    const headerLen = patch.readUInt32LE(8);
    const headerText = patch.subarray(12, 12 + headerLen).toString('utf-8');
    const signature: string = JSON.parse(headerText).signature;
    const sigOffset = 12 + headerText.indexOf(signature);
    const tampered = Buffer.from(patch);
    tampered[sigOffset] = tampered[sigOffset] === 0x30 ? 0x31 : 0x30;

    const result = await RvfaPatcher.applyPatch(file, tampered, {
      publicKey: keys.publicKey as Buffer,
      backup: false,
    });

    expect(result.success).toBe(false);
    expect(result.errors.join(' ')).toMatch(/signature verification failed/i);
    expect(readFileSync(file).equals(original)).toBe(true);
  });
});
