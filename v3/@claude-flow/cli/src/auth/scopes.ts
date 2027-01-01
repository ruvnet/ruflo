/**
 * ADR-306 scope <-> ADR-302 consent-domain mapping.
 *
 * The 5 ADR-306 scopes map 1:1 onto 5 `ConsentDomain` values that already
 * exist in src/funnel/types.ts (pre-provisioned for exactly this purpose —
 * see that file's own comments). No new consent machinery is needed; this
 * module is just the lookup table ADR-306 describes but never names in code.
 *
 * `inference` is the one scope the live auth.cognitum.one surface actually
 * grants today (see @claude-flow/security's oauth/client.ts). It is gated on
 * the `account` consent that `auth login` records.
 */

import type { ConsentDomain } from '../funnel/index.js';

export const SCOPE_TO_DOMAIN: Readonly<Record<string, ConsentDomain>> = Object.freeze({
  'account.create': 'account',
  'proxy.use': 'proxy-install',
  'cloud.route': 'cloud-routing',
  'telemetry.write': 'telemetry',
  'hosted.memory.use': 'hosted-memory',
  inference: 'account',
});

export function domainForScope(scope: string): ConsentDomain | undefined {
  return Object.prototype.hasOwnProperty.call(SCOPE_TO_DOMAIN, scope) ? SCOPE_TO_DOMAIN[scope] : undefined;
}

/** `login` always requests this scope only, on first run — ADR-306. */
export const INITIAL_SCOPE = 'account.create';

/** The scope the live auth server is asked for (`@claude-flow/security`'s OAUTH_SCOPE). */
export const REQUESTED_SCOPE = 'inference';

/**
 * The scopes a token response says were granted: its space-separated
 * `scope` field, or the requested scope when the server leaves it out
 * (RFC 6749 §5.1: an omitted scope means the requested scope was granted).
 */
export function grantedScopes(scope: unknown, requested: string = REQUESTED_SCOPE): string[] {
  if (typeof scope !== 'string' || !scope.trim()) return [requested];
  return [...new Set(scope.trim().split(/\s+/))];
}

/**
 * Scopes that lack a matching local consent receipt. Fail-closed (ADR-306):
 * a scope with no known consent domain is always reported, never let through.
 */
export function scopesWithoutConsent(
  scopes: readonly string[],
  hasConsent: (domain: ConsentDomain) => boolean,
): string[] {
  return scopes.filter((scope) => {
    const domain = domainForScope(scope);
    return domain === undefined || !hasConsent(domain);
  });
}
