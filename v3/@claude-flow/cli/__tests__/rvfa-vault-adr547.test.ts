/**
 * ADR-547: the RVFA API-key vault must be recoverable end-to-end.
 * Before this, the builder sealed keys under a throwaway random passphrase and
 * the runner read the wrong bytes with a different KDF, so no vault could open.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { encryptApiKeys, decryptApiKeys } from '../src/appliance/rvfa-builder.js';

function envFile(body: string): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'rvk-'));
  const path = join(dir, '.env');
  writeFileSync(path, body);
  return { path, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('RVFA vault (ADR-547)', () => {
  it('round-trips with the passphrase and uses the RVK2 layout', () => {
    const f = envFile('ANTHROPIC_API_KEY=sk-test-1\nOPENAI_API_KEY=sk-test-2\n');
    try {
      const blob = encryptApiKeys(f.path, 'correct horse battery staple');
      expect(blob.subarray(0, 4).toString()).toBe('RVK2');
      expect(blob.includes(Buffer.from('sk-test-1'))).toBe(false);
      expect(decryptApiKeys(blob, 'correct horse battery staple')).toEqual({
        ANTHROPIC_API_KEY: 'sk-test-1', OPENAI_API_KEY: 'sk-test-2',
      });
    } finally { f.done(); }
  }, 30000);

  it('rejects a wrong passphrase and any tampering, including the header', () => {
    const f = envFile('K=v\n');
    try {
      const blob = encryptApiKeys(f.path, 'pw-one-pw-one');
      expect(() => decryptApiKeys(blob, 'pw-two-pw-two')).toThrow();
      for (const i of [1, 10, 40, blob.length - 1]) {
        const bad = Buffer.from(blob);
        bad[i] ^= 0x01;
        expect(() => decryptApiKeys(bad, 'pw-one-pw-one')).toThrow();
      }
    } finally { f.done(); }
  }, 60000);

  it('uses a fresh salt per call', () => {
    const f = envFile('K=v\n');
    try {
      const a = encryptApiKeys(f.path, 'pw-pw-pw-pw');
      const b = encryptApiKeys(f.path, 'pw-pw-pw-pw');
      expect(a.subarray(4, 36).equals(b.subarray(4, 36))).toBe(false);
    } finally { f.done(); }
  }, 30000);

  it('still reads the legacy (pre-ADR-547) layout', () => {
    const salt = randomBytes(32);
    const key = scryptSync('legacy-pass', salt, 32, { N: 16384, r: 8, p: 1 });
    const iv = randomBytes(16);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([c.update(JSON.stringify({ A: 'b' })), c.final()]);
    const legacy = Buffer.concat([salt, iv, c.getAuthTag(), enc]);
    expect(decryptApiKeys(legacy, 'legacy-pass')).toEqual({ A: 'b' });
  });
});
