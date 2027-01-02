// #5708: allowedBase containment is checked on path-component boundaries, with
// the base normalized like the path (separators, duplicate and trailing slashes).
import { describe, expect, it } from 'vitest';
import { validatePath } from '../../src/security/input-validation.js';

describe('validatePath allowedBase (#5708)', () => {
  it('rejects a sibling directory that shares the base as a string prefix', () => {
    expect(validatePath('/srv/app-secret/key', '/srv/app').valid).toBe(false);
    expect(validatePath('C:\\srv\\app2\\key', 'C:\\srv\\app').valid).toBe(false);
  });

  it('accepts paths inside the base, POSIX and Windows forms', () => {
    expect(validatePath('/srv/app/key', '/srv/app')).toEqual({ valid: true, sanitized: '/srv/app/key' });
    expect(validatePath('C:\\srv\\app\\key', 'C:\\srv\\app')).toEqual({ valid: true, sanitized: 'C:/srv/app/key' });
    expect(validatePath('/srv/app', '/srv/app').valid).toBe(true);
  });

  it('treats a trailing slash on the base the same as none', () => {
    expect(validatePath('/srv/app/key', '/srv/app/').valid).toBe(true);
    expect(validatePath('/srv/app-secret/key', '/srv/app/').valid).toBe(false);
    expect(validatePath('/srv/app/', '/srv/app').valid).toBe(true);
    expect(validatePath('/etc/passwd', '/').valid).toBe(true);
  });

  it('keeps the traversal, tilde, null-byte and length rules', () => {
    expect(validatePath('/srv/app/../etc', '/srv/app').valid).toBe(false);
    expect(validatePath('~/x', '/srv/app').valid).toBe(false);
    expect(validatePath('/srv/app/a\0b', '/srv/app').error).toBe('Path contains null bytes');
    expect(validatePath('/srv/app/' + 'a'.repeat(5000), '/srv/app').error).toBe('Path is too long');
    expect(validatePath('relative/file', '/srv/app').valid).toBe(true);
  });
});
