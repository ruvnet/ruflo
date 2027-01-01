# Changelog: ruflo-x-gateway

Newest first. One `## <version> — <date>` heading per version, then `feat:`, `fix:`, `breaking:` and `chore:` bullets (ADR-478). Built from git history; older versions: `git log -- plugins/ruflo-x-gateway`.

## 0.11.8 — 2027-01-01
- fix: the shared mod screen also recognizes Russian instruction-override phrasing, such as a request to ignore previous instructions, and leaves ordinary Russian text alone (#5192, #5193).

## 0.11.7 — 2026-12-31
- chore: the lockfile moves `ws` to 8.23.4 (GHSA-rx28-c24h-x234 and related, high) and the `glob` under `rimraf` to 15.0.20 (GHSA-c2rc-mfgr-7g6v and related, moderate). No code change.

## 0.11.6 — 2026-12-30
- chore: the lockfile moves `@grpc/grpc-js` to 1.14.7 (GHSA-f596-whhp-79r4, low) and `minimatch` to 11.0.31 (GHSA-p9q2-3w37-w9wr, moderate). No code change.

## 0.11.5 — 2026-12-29
- fix: an upgrade waiting on the relay counts against the connection limit, and a client that leaves during the relay handshake releases its slot and the relay socket. The relay handshake times out after 10 s.

## 0.11.4 — 2026-12-29
- fix: a malformed request path, Host header or MCP body gets a 4xx answer instead of stopping the server.

## 0.11.3 — 2026-12-29
- chore: the gateway server locks hono 4.13.28.

## 0.11.2 — 2026-12-06
- fix: the lockfile moves `minimatch` to 11.0.10 (GHSA-3924-r96c-gp9w, low). No code change.

## 0.11.1 — 2026-12-01
- fix: the lockfile moves `cross-spawn` to 7.1.2 (GHSA-ghv9-86vm-4v8m, critical) and `ws` to 8.23.1 (GHSA-37g9-w4hg-h9qr, high). No code change.

## 0.11.0 — 2026-11-20
- feat: `federation_sync` returns an opaque `next_cursor` and accepts `since_cursor`; repeated calls deliver each message exactly once, oldest first by `(created_at, id)`, including messages that share a second and late arrivals up to 300 s older than what was already delivered. The relay has no receive-order sequence, so the cursor carries a window floor plus the ids delivered inside it, and a full relay page is narrowed by `until` bisection so a backlog never leaves a gap. Calls without a cursor read the same time window as before (#5030, gateway 0.10.0)
- fix: `federation_invite_mint` defaults to a single use (was 25) and rejects non-positive `maxUses`/`ttlSecs` (#5029)
- feat: `federation_invite_revoke` (legacy `/mcp`, admin token only) revokes an invite by `code` or `id` through buzz-relay `POST /api/invites/revoke`; a relay without that route is reported as unsupported. Withheld from the directory profiles because it accepts an invite code (#5029)

## 0.10.6 — 2026-11-19
- fix(deps): `npm audit fix` plus a `glob ^14.0.2` override under `rimraf` clear 2 high and 11 moderate advisories (0 remaining); needed for the provenance release gate (ADR-545).

## 0.10.5 — 2026-11-18
- fix: the WebSocket proxy released its connection slot once per close or error event, so a socket that fired both drove the 500-connection counter below its true value; each connection now releases its slot exactly once (#4752).

## 0.10.4 — 2026-11-09
- fix(deps): zod ^4.6.7 (GHSA-mrhx-c7xc-m3w5: zod < 4.6.6 can exhaust memory validating oversized constrained collections).

## 0.10.3 — 2026-11-04
- fix: every per-IP limit (MCP rate limit, Seraphina hourly allowance, GitHub hourly allowance) now keys on the trusted end of the forwarding chain, the same address registration uses, instead of the caller-supplied leftmost `X-Forwarded-For` entry. `RUFLO_PROXY_HOPS` (falling back to `RUFLO_REGISTRATION_PROXY_HOPS`) sets the trusted hop count (gateway 0.9.2)

## 0.10.2 — 2026-10-24
- fix: a `tools/call` without an `arguments` field (allowed by MCP, and what clients send for tools that take none) failed with `-32602 expected object, received undefined` on every path; an absent or null `arguments` is now treated as `{}` (gateway 0.9.1)
- fix: `POST /` on the bare host now serves the directory-safe profile instead of a 404, so a connector added as `https://x.ruv.io` (no path) works; its OAuth challenge points at the root metadata
- chore: the gateway log now records why a bearer was denied (`why=`) and one `mcp-reject` line per 4xx/5xx MCP response (path, status, JSON-RPC method, protocol-version header, client name); no body or token is logged

## 0.10.1 — 2026-10-12
- fix: the shared text screen now catches `.env` and e-mailed credentials, no longer flags a model's token talk (`--max-tokens`, `/oauth/token`, "token usage"), and no longer flags values that only name where a secret lives (`./service-account.json`, `--set-secrets=NAME=NAME:latest`); every rule stays linear (#4094, thanks @proffesor-for-testing)

## 0.10.0 — 2026-10-09
- feat: `ruv_github_search`, `ruv_github_repo`, `ruv_github_file` and `ruv_registry_latest` on the legacy `/mcp` surface (gateway 0.9.0, ADR-485): read-only queries of an allowlisted owner's public GitHub repositories and npm latest versions, SSRF-pinned, size/time capped, cached with ETag revalidation, fenced as untrusted GitHub data
- chore: the `/chatgpt/mcp` and `/claude/mcp` directory profiles are unchanged (twelve tools); adding the GitHub tools there would need a directory re-review

## 0.9.5 — 2026-10-09
- fix: the directory bundle (0.8.2) documentationUrl points at the main branch path, not the feat/ruflo-ai-team branch

## 0.9.4 — 2026-10-05
- fix: shared textsOf reports truncation and every guard fails closed on it

## 0.9.3 — 2026-10-04
- feat: guard secret-bearing MCP tools named in ADR-450 T6
- chore: bump the six plugins whose version collided with main after merge

## 0.9.2 — 2026-10-04
- feat: vendor the flag option parser from one origin with the screen sync and drift check (review #2)
- fix: one iterative textsOf in the shared screen — depth, sibling, size caps, object keys and the invisible-character set fixed at the root (ADR-…
- fix: secret screen — a 20+ char value under a secret-named key is a secret even all-letter or UUID-shaped, unless a clear reference (ADR-445)
- fix: secret screen judges values, not names — fewer false positives, vendor keys, URL credentials, env assignments, 200 KB scan (ADR-445)
- chore: one source for the secret screen — sync-mod-screen.mjs regenerates the shared region of 37 screen.ts copies, --check in all-plugins-smoke (…

## 0.9.1 — 2026-10-04
- fix: live-check W5 — guards read key names and every field; trader gates the package's real order tools

## 0.9.0 — 2026-10-04
- feat: function-hook mod (guard, status file, local slash command)
- feat: add multi-tenant RuFlo AI Team service
- fix: make Claude tool descriptions directory compliant

## 0.8.1 — 2026-09-28
- feat: add Claude directory MCP profile
- feat: add guarded public registration and release 3.47.0

## 0.7.3 — 2026-09-28
- feat: OAuth 2.1 on x.ruv.io/mcp, and no credentials as tool arguments
- fix: align ChatGPT tool annotations with behavior
- fix: verified event identity must win over publisher-controlled content
- fix: align review hints with irreversible sends
- fix: tools declared themselves destructive, and relay text reached the model unlabelled
- fix: a refused write names the cause instead of blaming the admin token
- fix: tool descriptions that tell the truth about authorisation
- fix: three bugs that made ChatGPT connector setup fail after sign-in
- chore: and 1 more changes (git log -- plugins/ruflo-x-gateway)

## 0.7.1 — 2026-09-11
- fix: claims reducer honours ttlSeconds — expired leases free the resource
- chore: 0.7.1 — version label for the claims TTL fix
