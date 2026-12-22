import { describe, expect, it } from 'vitest';
import { resolveAuthBaseUrl, validateTokenResponse } from '../src/oauth/client.js';

describe('COGNITUM_AUTH_URL override', () => {
  it('defaults to the production origin', () => {
    expect(resolveAuthBaseUrl(undefined)).toBe('https://auth.cognitum.one');
    expect(resolveAuthBaseUrl('   ')).toBe('https://auth.cognitum.one');
  });

  it('accepts an https origin and plain http only on loopback', () => {
    expect(resolveAuthBaseUrl('https://auth.example.test/')).toBe('https://auth.example.test');
    expect(resolveAuthBaseUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(resolveAuthBaseUrl('http://localhost:8787')).toBe('http://localhost:8787');
    expect(resolveAuthBaseUrl('http://[::1]:8787')).toBe('http://[::1]:8787');
  });

  it.each([
    'http://auth.example.test',
    'ftp://auth.example.test',
    'https://user:pass@auth.example.test',
    'https://auth.example.test/some/path',
    'https://auth.example.test?x=1',
    'not a url',
  ])('refuses %s', (value) => {
    expect(() => resolveAuthBaseUrl(value)).toThrow(/COGNITUM_AUTH_URL/);
  });
});

describe('validateTokenResponse', () => {
  it('accepts a well-formed response and keeps known fields', () => {
    expect(
      validateTokenResponse({
        access_token: 'a',
        token_type: 'Bearer',
        refresh_token: 'r',
        expires_in: 900,
        scope: 'inference',
        account_email: 'x@example.test',
        extra: 'dropped',
      }),
    ).toEqual({
      access_token: 'a',
      token_type: 'Bearer',
      refresh_token: 'r',
      expires_in: 900,
      scope: 'inference',
      account_email: 'x@example.test',
    });
  });

  it.each([
    null,
    [],
    'token',
    {},
    { access_token: '' },
    { access_token: 42 },
    { access_token: 'a', expires_in: '900' },
    { access_token: 'a', expires_in: -1 },
    { access_token: 'a', expires_in: Number.NaN },
    { access_token: 'a', refresh_token: 7 },
    { access_token: 'a', scope: ['inference'] },
  ])('rejects %j', (body) => {
    expect(validateTokenResponse(body)).toBeNull();
  });
});
