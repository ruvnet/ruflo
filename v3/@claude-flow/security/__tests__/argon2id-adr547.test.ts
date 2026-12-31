import { describe, it, expect } from 'vitest';
import * as bcrypt from 'bcryptjs';
import { PasswordHasher } from '../src/password-hasher.js';
import { argon2idHash, argon2idVerify } from '../src/argon2id.js';

describe('ADR-547 phase 5 argon2id', () => {
  const h = new PasswordHasher();
  it('hashes new passwords with argon2id and verifies them', async () => {
    const hash = await h.hash('Correct-Horse9');
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    expect(await h.verify('Correct-Horse9', hash)).toBe(true);
    expect(h.needsRehash(hash)).toBe(false);
  }, 120000);
  it('rejects a wrong password', async () => {
    const cheap = await argon2idHash('Correct-Horse9', { m: 1024, t: 1, p: 1 });
    expect(await h.verify('Wrong-Horse99', cheap)).toBe(false);
    expect(await h.verify('Correct-Horse9', cheap)).toBe(true);
  });
  it('uses a fresh salt per hash', async () => {
    const a = await argon2idHash('Passw0rd-xyz', { m: 1024, t: 1, p: 1 });
    const b = await argon2idHash('Passw0rd-xyz', { m: 1024, t: 1, p: 1 });
    expect(a).not.toBe(b);
  });
  it('still verifies legacy bcrypt and asks for a rehash', async () => {
    const legacy = await bcrypt.hash('Correct-Horse9', 10);
    expect(await h.verify('Correct-Horse9', legacy)).toBe(true);
    expect(h.needsRehash(legacy)).toBe(true);
  });
  it('bcrypt remains selectable', async () => {
    const b = new PasswordHasher({ algorithm: 'bcrypt' });
    const hash = await b.hash('Correct-Horse9');
    expect(hash.startsWith('$2')).toBe(true);
    expect(b.needsRehash(hash)).toBe(false);
  });
  it('flags weak argon2 params for rehash and refuses absurd ones', async () => {
    const weak = await argon2idHash('Passw0rd-xyz', { m: 1024, t: 1, p: 1 });
    expect(h.needsRehash(weak)).toBe(true);
    expect(await argon2idVerify('x', '$argon2id$v=19$m=999999999,t=3,p=1$AAAA$AAAA')).toBe(false);
  });
});
