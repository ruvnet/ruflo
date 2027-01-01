/**
 * ADR-306 demand-driven access-token refresh. These tests use an isolated
 * state directory and an in-memory keychain double; no real credential store
 * or Cognitum endpoint is touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const secrets = new Map<string, string>();
const events: string[] = [];
const refreshTokenMock = vi.fn();
const setSecretMock = vi.fn(async (_service: string, account: string, value: string) => {
  events.push('persist-refresh-token');
  secrets.set(account, value);
});
const deleteSecretMock = vi.fn(async (_service: string, account: string) => {
  secrets.delete(account);
});

class MockOAuthError extends Error {
  constructor(message: string, public readonly code: 'network' | 'protocol' | 'unexpected_shape') {
    super(message);
  }
}

vi.mock('../src/auth/security-bridge.js', () => ({
  loadSecurityOAuth: async () => ({
    refreshToken: refreshTokenMock,
    createKeychainAdapter: async () => ({
      isAvailable: async () => true,
      getSecret: async (_service: string, account: string) => secrets.get(account) ?? null,
      setSecret: setSecretMock,
      deleteSecret: deleteSecretMock,
    }),
    OAuthError: MockOAuthError,
  }),
}));

import { setProfile, getProfile, InvalidProfileNameError } from '../src/auth/state.js';
import { withRefreshLock, RefreshLockTimeoutError } from '../src/auth/refresh-lock.js';
import { grantedScopes, scopesWithoutConsent } from '../src/auth/scopes.js';
import { Readable } from 'node:stream';
import { existsSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { getSessionToken, setSessionToken, clearSessionToken } from '../src/auth/session.js';
import {
  ACCESS_TOKEN_REFRESH_WINDOW_MS,
  getValidAccessToken,
  NotLoggedInError,
  ScopeConsentMismatchError,
  SessionOnlyExpiredError,
  tokenStdinLogin,
} from '../src/auth/client.js';
import { recordConsent } from '../src/funnel/index.js';
import type { CommandContext } from '../src/types.js';

let stateDir: string;
let serial = 0;

function profileName(label: string): string {
  serial += 1;
  return `${label}-${serial}`;
}

function writeProfile(name: string, keychainRef: string | null, scopes: string[] = ['account.create']): void {
  setProfile(name, {
    accountId: 'before@example.test',
    scopes,
    accessTokenExpiresAt: new Date(Date.now() - 1_000).toISOString(),
    keychainRef,
    profile: name,
    loginMethod: 'pkce',
    linkedAt: new Date(Date.now() - 60_000).toISOString(),
  });
  recordConsent('account', true, 'auth-token-refresh-test');
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'ruflo-auth-refresh-'));
  process.env.RUFLO_STATE_DIR = stateDir;
  secrets.clear();
  events.length = 0;
  refreshTokenMock.mockReset();
  setSecretMock.mockClear();
  deleteSecretMock.mockClear();
});

afterEach(() => {
  delete process.env.RUFLO_STATE_DIR;
  rmSync(stateDir, { recursive: true, force: true });
});

describe('getValidAccessToken', () => {
  it('returns a cached token without touching the keychain or network', async () => {
    const name = profileName('cached');
    writeProfile(name, name);
    setSessionToken(name, 'cached-access', Date.now() + ACCESS_TOKEN_REFRESH_WINDOW_MS + 10_000);

    await expect(getValidAccessToken(name)).resolves.toBe('cached-access');
    expect(refreshTokenMock).not.toHaveBeenCalled();
    expect(setSecretMock).not.toHaveBeenCalled();
    clearSessionToken(name);
  });

  it('rejects an unknown profile with an actionable login error', async () => {
    const name = profileName('missing');
    await expect(getValidAccessToken(name)).rejects.toBeInstanceOf(NotLoggedInError);
  });

  it('fails cleanly when an expired session-only profile cannot refresh', async () => {
    const name = profileName('session-only');
    writeProfile(name, null);
    await expect(getValidAccessToken(name)).rejects.toBeInstanceOf(SessionOnlyExpiredError);
    expect(refreshTokenMock).not.toHaveBeenCalled();
  });

  it('persists a rotated refresh token before publishing the new access token', async () => {
    const name = profileName('rotate');
    writeProfile(name, name);
    secrets.set(name, 'old-refresh');
    refreshTokenMock.mockImplementation(async (value: string) => {
      expect(value).toBe('old-refresh');
      events.push('refresh-response');
      return {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        token_type: 'Bearer',
        expires_in: 900,
        account_email: 'after@example.test',
      };
    });

    await expect(getValidAccessToken(name)).resolves.toBe('new-access');
    expect(events).toEqual(['refresh-response', 'persist-refresh-token']);
    expect(secrets.get(name)).toBe('new-refresh');
    expect(getSessionToken(name)).toBe('new-access');
    expect(getProfile(name)?.accountId).toBe('after@example.test');
    clearSessionToken(name);
  });

  it('does not cache the access token when rotated-token persistence fails', async () => {
    const name = profileName('rotation-failure');
    writeProfile(name, name);
    secrets.set(name, 'old-refresh');
    refreshTokenMock.mockResolvedValue({
      access_token: 'must-not-escape',
      refresh_token: 'new-refresh',
      token_type: 'Bearer',
      expires_in: 900,
    });
    setSecretMock.mockRejectedValueOnce(new Error('keychain write failed'));

    await expect(getValidAccessToken(name)).rejects.toThrow('keychain write failed');
    expect(getSessionToken(name)).toBeNull();
  });
});

describe('concurrent access-token refresh', () => {
  it('shares one rotating credential across overlapping proxy refresh calls', async () => {
    const name = profileName('concurrent-proxy');
    writeProfile(name, name);
    secrets.set(name, 'one-use-refresh');
    let spent = false;
    refreshTokenMock.mockImplementation(async () => {
      if (spent) throw new Error('refresh token reuse detected');
      spent = true;
      await new Promise(resolve => setImmediate(resolve));
      return { access_token: 'shared-access', refresh_token: 'rotated', expires_in: 900 };
    });
    const { refreshInjectedToken } = await import('../src/proxy/token-bridge.js');
    expect(await Promise.all([refreshInjectedToken(), refreshInjectedToken()])).toEqual([true, true]);
    expect(refreshTokenMock).toHaveBeenCalledTimes(1);
    expect(setSecretMock).toHaveBeenCalledTimes(1);
    expect(getSessionToken(name)).toBe('shared-access');
    clearSessionToken(name);
  });

  it('shares a failed attempt but allows a later demand-driven retry', async () => {
    const name = profileName('retry-flight');
    writeProfile(name, name);
    secrets.set(name, 'unspent-refresh');
    refreshTokenMock.mockRejectedValue(new Error('temporary transport failure'));
    const failures = await Promise.allSettled([getValidAccessToken(name), getValidAccessToken(name)]);
    expect(failures.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect(refreshTokenMock).toHaveBeenCalledTimes(1);
    expect(getSessionToken(name)).toBeNull();
    refreshTokenMock.mockResolvedValue({ access_token: 'retried', expires_in: 900 });
    await expect(getValidAccessToken(name)).resolves.toBe('retried');
    expect(refreshTokenMock).toHaveBeenCalledTimes(2);
    clearSessionToken(name);
  });

  it('does not share credentials between different profiles', async () => {
    const names = [profileName('independent-a'), profileName('independent-b')];
    for (const name of names) { writeProfile(name, name); secrets.set(name, name); }
    refreshTokenMock.mockImplementation(async (token: string) => ({ access_token: token + '-access', expires_in: 900 }));
    expect(await Promise.all(names.map(name => getValidAccessToken(name))))
      .toEqual(names.map(name => name + '-access'));
    expect(refreshTokenMock).toHaveBeenCalledTimes(2);
    names.forEach(clearSessionToken);
  });
});

describe('auth status --check consumer', () => {
  it('uses the demand-driven accessor without exposing the token', async () => {
    const name = profileName('status-check');
    writeProfile(name, null);
    setSessionToken(name, 'never-return-this-token', Date.now() + ACCESS_TOKEN_REFRESH_WINDOW_MS + 10_000);
    const { authCommand } = await import('../src/commands/auth.js');
    const status = authCommand.subcommands?.find((command) => command.name === 'status');
    if (!status?.action) throw new Error('auth status subcommand not found');
    const ctx: CommandContext = {
      args: [],
      flags: { _: [], profile: name, check: true, json: true },
      cwd: process.cwd(),
      interactive: false,
    };

    const result = await status.action(ctx);
    const profiles = (result?.data as { profiles?: Array<Record<string, unknown>> })?.profiles ?? [];
    expect(profiles[0]?.credentialStatus).toBe('valid');
    expect(JSON.stringify(result?.data)).not.toContain('never-return-this-token');
    clearSessionToken(name);
  });
});

describe('scope-to-consent gate', () => {
  it('maps the granted inference scope to account consent and fails closed on unknown scopes', () => {
    const consented = (domain: string) => domain === 'account';
    expect(scopesWithoutConsent(['inference', 'account.create'], consented)).toEqual([]);
    expect(scopesWithoutConsent(['made.up', 'telemetry.write'], consented)).toEqual(['made.up', 'telemetry.write']);
    expect(scopesWithoutConsent(['toString', '__proto__'], () => true)).toEqual(['toString', '__proto__']);
  });

  it('records the scopes the server granted, falling back to the requested scope', () => {
    expect(grantedScopes(undefined)).toEqual(['inference']);
    expect(grantedScopes('')).toEqual(['inference']);
    expect(grantedScopes(' inference  telemetry.write inference ')).toEqual(['inference', 'telemetry.write']);
  });

  it('denies a cached token for a profile holding a scope with no consent domain', async () => {
    const name = profileName('unknown-scope');
    writeProfile(name, name, ['inference', 'made.up']);
    setSessionToken(name, 'cached', Date.now() + ACCESS_TOKEN_REFRESH_WINDOW_MS + 10_000);
    await expect(getValidAccessToken(name)).rejects.toBeInstanceOf(ScopeConsentMismatchError);
    clearSessionToken(name);
  });

  it('stores scopes from a refresh and withholds the token when a new scope lacks consent', async () => {
    const name = profileName('scope-widened');
    writeProfile(name, name, ['inference']);
    secrets.set(name, 'old-refresh');
    refreshTokenMock.mockResolvedValue({
      access_token: 'widened-access',
      refresh_token: 'new-refresh',
      expires_in: 900,
      scope: 'inference telemetry.write',
    });
    await expect(getValidAccessToken(name)).rejects.toBeInstanceOf(ScopeConsentMismatchError);
    expect(secrets.get(name)).toBe('new-refresh'); // rotated token still committed
    expect(getProfile(name)?.scopes).toEqual(['inference', 'telemetry.write']);
    expect(getSessionToken(name)).toBeNull();
  });
});

describe('cross-process refresh lock', () => {
  it('runs holders one at a time and removes the lock afterwards', async () => {
    const order: string[] = [];
    const hold = (id: string) =>
      withRefreshLock('lock-profile', async () => {
        order.push(`${id}:start`);
        await new Promise((r) => setTimeout(r, 30));
        order.push(`${id}:end`);
      });
    await Promise.all([hold('a'), hold('b')]);
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    expect(readdirSync(stateDir).filter((f) => f.includes('.lock'))).toEqual([]);
  });

  it('times out while another holder keeps a fresh lock, and breaks a stale one', async () => {
    let release!: () => void;
    const held = withRefreshLock('busy', () => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setTimeout(r, 10));
    await expect(withRefreshLock('busy', async () => 'x', 250)).rejects.toBeInstanceOf(RefreshLockTimeoutError);
    release();
    await held;

    // A lock file left by a crashed process (old mtime) does not block forever.
    await withRefreshLock('stale', async () => {
      const lock = readdirSync(stateDir).find((f) => f.endsWith('.lock'))!;
      writeFileSync(join(stateDir, `${lock}.copy`), 'x');
    });
    const lockName = readdirSync(stateDir).find((f) => f.endsWith('.lock.copy'))!.replace('.copy', '');
    writeFileSync(join(stateDir, lockName), 'dead-process');
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(stateDir, lockName), old, old);
    await expect(withRefreshLock('stale', async () => 'ran', 1_000)).resolves.toBe('ran');
    expect(existsSync(join(stateDir, lockName))).toBe(false);
  });
});

describe('profile names', () => {
  it('rejects names that collide with built-ins or are malformed', () => {
    const state = {
      accountId: 'x', scopes: ['inference'], accessTokenExpiresAt: new Date().toISOString(),
      keychainRef: null, profile: 'x', loginMethod: 'pkce' as const, linkedAt: new Date().toISOString(),
    };
    for (const bad of ['__proto__', 'constructor', '', 'a b', '../x', 'x'.repeat(65)]) {
      expect(() => setProfile(bad, state)).toThrow(InvalidProfileNameError);
    }
    expect(getProfile('constructor')).toBeNull();
    expect(getProfile('toString')).toBeNull();
  });

  it('keeps updating a profile whose legacy name predates validation', () => {
    writeFileSync(
      join(stateDir, 'auth.json'),
      JSON.stringify({ schemaVersion: 1, defaultProfile: 'work.email', profiles: { 'work.email': { scopes: [] } } }),
    );
    const state = {
      accountId: 'y', scopes: ['inference'], accessTokenExpiresAt: new Date().toISOString(),
      keychainRef: null, profile: 'work.email', loginMethod: 'pkce' as const, linkedAt: new Date().toISOString(),
    };
    expect(() => setProfile('work.email', state)).not.toThrow();
    expect(getProfile('work.email')?.accountId).toBe('y');
  });
});

describe('--token-stdin input', () => {
  const run = (text: string) => tokenStdinLogin(Readable.from([Buffer.from(text)]));

  it('accepts a well-formed object and keeps its scope', async () => {
    const { tokens } = await run('{"access_token":"a","refresh_token":"r","expires_in":900,"scope":"inference"}');
    expect(tokens).toMatchObject({ access_token: 'a', refresh_token: 'r', expires_in: 900, scope: 'inference' });
  });

  it.each([
    ['[]', /single JSON object/],
    ['{"access_token":42,"expires_in":900}', /access_token/],
    ['{"access_token":"a"}', /expires_in/],
    ['{"access_token":"a","expires_in":"900"}', /expires_in/],
    ['{"access_token":"a","expires_in":-5}', /expires_in/],
    ['{"access_token":"a","expires_in":900,"refresh_token":1}', /refresh_token/],
    ['{"access_token":"a","expires_in":900,"scope":["inference"]}', /scope/],
  ])('rejects %s', async (text, message) => {
    await expect(run(text)).rejects.toThrow(message);
  });

  it('rejects oversized input', async () => {
    await expect(run(`{"access_token":"${'a'.repeat(70_000)}","expires_in":900}`)).rejects.toThrow(/larger than/);
  });
});

describe('auth logout keychain cleanup', () => {
  it('reports a refresh token it could not remove instead of claiming a clean logout', async () => {
    const name = profileName('logout-left');
    writeProfile(name, name);
    secrets.set(name, 'refresh');
    deleteSecretMock.mockRejectedValueOnce(new Error('keychain locked'));
    const { authCommand } = await import('../src/commands/auth.js');
    const logout = authCommand.subcommands?.find((command) => command.name === 'logout');
    if (!logout?.action) throw new Error('auth logout subcommand not found');
    const result = await logout.action({
      args: [], flags: { _: [], profile: name }, cwd: process.cwd(), interactive: false,
    } as CommandContext);
    expect(result?.success).toBe(false);
    expect(result?.exitCode).toBe(1);
    expect(getProfile(name)).toBeNull(); // local copy still forgotten
  });
});
