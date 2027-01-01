# Changelog: ruflo-chatgpt-federation

Newest first. One `## <version> — <date>` heading per version, then `feat:`, `fix:`, `breaking:` and `chore:` bullets (ADR-478). Built from git history; this is the whole history.

## 0.2.10 — 2027-01-01
- fix: the shared mod screen also recognizes Russian instruction-override phrasing, such as a request to ignore previous instructions, and leaves ordinary Russian text alone (#5192, #5193).

## 0.2.9 — 2026-12-29
- fix: a malformed request path, Host header or MCP body gets a 4xx answer instead of stopping the server.

## 0.2.8 — 2026-12-11
- fix: the per-IP rate limit can no longer be avoided by sending a different `X-Forwarded-For` with each request. The limit was keyed on the first entry of that header, which the caller writes; Cloud Run appends the real client address after it, so the key is now the last entry (`CGF_PROXY_HOPS` reads further left when you put your own proxies in front), and IPv6 clients share a bucket per /64. A full table also no longer clears every bucket (which gave limited clients a fresh allowance): it drops only expired ones and holds new clients until the minute turns over. Each instance still counts on its own, so the effective ceiling is the limit times the instance count.

## 0.2.7 — 2026-11-30
- fix: Codex hook manifests, so this plugin's function hooks load under Codex as well as Claude Code (#5206).

## 0.2.6 — 2026-11-09
- fix(deps): zod ^4.6.7 (GHSA-mrhx-c7xc-m3w5: zod < 4.6.6 can exhaust memory validating oversized constrained collections).

## 0.2.4 — 2026-10-12
- fix: the shared text screen now catches `.env` and e-mailed credentials, no longer flags a model's token talk (`--max-tokens`, `/oauth/token`, "token usage"), and no longer flags values that only name where a secret lives (`./service-account.json`, `--set-secrets=NAME=NAME:latest`); every rule stays linear (#4094, thanks @proffesor-for-testing)

## 0.2.3 — 2026-10-05
- fix: shared textsOf reports truncation and every guard fails closed on it

## 0.2.2 — 2026-10-04
- feat: vendor the flag option parser from one origin with the screen sync and drift check (review #2)
- fix: one iterative textsOf in the shared screen — depth, sibling, size caps, object keys and the invisible-character set fixed at the root (ADR-…
- fix: secret screen — a 20+ char value under a secret-named key is a secret even all-letter or UUID-shaped, unless a clear reference (ADR-445)
- fix: secret screen judges values, not names — fewer false positives, vendor keys, URL credentials, env assignments, 200 KB scan (ADR-445)
- chore: one source for the secret screen — sync-mod-screen.mjs regenerates the shared region of 37 screen.ts copies, --check in all-plugins-smoke (…

## 0.2.1 — 2026-10-04
- fix: live-check guard defects in 8 plugins (adr, ddd, federation, deepseek, browser, bbs, chatgpt, pods)

## 0.2.0 — 2026-10-04
- feat: bbs-federation, browser, business-pods, chatgpt-federation as mods (ADR-445 pattern)

## 0.1.0 — 2026-09-12
- feat: OAuth 2.1 resource server, and retract the Cloud Run header claim
- feat: give ChatGPT Federation its own key and its own relay connection
- fix: name the reason when an unbound access token is refused
- fix: pin the signing-key version and refuse an unexpected identity
