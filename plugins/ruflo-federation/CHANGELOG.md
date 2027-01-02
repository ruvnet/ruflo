# Changelog: ruflo-federation

Newest first. One `## <version> — <date>` heading per version, then `feat:`, `fix:`, `breaking:` and `chore:` bullets (ADR-478). Built from git history; this is the whole history.

## 0.4.3 — 2027-01-01
- fix: the shared mod screen also recognizes Russian instruction-override phrasing, such as a request to ignore previous instructions, and leaves ordinary Russian text alone (#5192, #5193).

## 0.4.2 — 2026-12-30
- fix: Pin the federation examples to 1.0.8 and keep the coordinator’s memory and hook commands on `@claude-flow/cli@latest`. Document the commands and status fields available in the pinned runtime (#5422).

## 0.4.1 — 2026-11-30
- fix: Codex hook manifests, so this plugin's function hooks load under Codex as well as Claude Code (#5206).

## 0.4.0 — 2026-11-09
- feat: a separate `piiGuard` option (default on, so nothing changes unless you turn it off). With it off, an outbound federation message that holds only personal data (an SSN or a card number) is let through, while a key, token or password, and input too large to screen, are still refused whenever `guard` is on. Before, the one `guard` switch covered both, so turning off PII refusals also turned off secret screening (#4861)

## 0.3.7 — 2026-10-29
- chore: operational skills are user-invoked only (`disable-model-invocation: true`) and long skill/command descriptions are cut to one sentence, so they cost less prompt on every turn (ADR-507, #4588). Every skill is still available as `/<skill>`.

## 0.3.6 — 2026-10-12
- fix: the shared text screen now catches `.env` and e-mailed credentials, no longer flags a model's token talk (`--max-tokens`, `/oauth/token`, "token usage"), and no longer flags values that only name where a secret lives (`./service-account.json`, `--set-secrets=NAME=NAME:latest`); every rule stays linear (#4094, thanks @proffesor-for-testing)

## 0.3.5 — 2026-10-11
- fix: drop the invalid `--train-neural` post-task flag from the federation-coordinator agent; ADR cross-links repaired; smoke expectation corrected to 13

## 0.3.4 — 2026-10-05
- fix: shared textsOf reports truncation and every guard fails closed on it

## 0.3.3 — 2026-10-04
- feat: guard secret-bearing MCP tools named in ADR-450 T6
- chore: bump the six plugins whose version collided with main after merge

## 0.3.2 — 2026-10-04
- feat: vendor the flag option parser from one origin with the screen sync and drift check (review #2)
- fix: one iterative textsOf in the shared screen — depth, sibling, size caps, object keys and the invisible-character set fixed at the root (ADR-…
- fix: secret screen — a 20+ char value under a secret-named key is a secret even all-letter or UUID-shaped, unless a clear reference (ADR-445)
- fix: secret screen judges values, not names — fewer false positives, vendor keys, URL credentials, env assignments, 200 KB scan (ADR-445)
- chore: one source for the secret screen — sync-mod-screen.mjs regenerates the shared region of 37 screen.ts copies, --check in all-plugins-smoke (…

## 0.3.1 — 2026-10-04
- fix: live-check guard defects in 8 plugins (adr, ddd, federation, deepseek, browser, bbs, chatgpt, pods)

## 0.3.0 — 2026-10-04
- feat: function-hook mod (secret guard, /federation-mod, status file)

## 0.2.1 — 2026-07-16
- feat: adopt plugin contract — 3-gate alignment + ADR-097 budget integration + smoke (ADR-0001)
- fix: harden hooks, statusline, security, and plugin MCP integration
- fix: reconcile stale smoke contract assertions across 23 plugins
- chore: darwin-plugins iter 2 — ruflo-federation: fix misleading commands table (slash commands vs skills)
- chore: darwin-plugins iter 1 — ruflo-federation: add 'Use when' guidance to federation-status (ADR-112)
- chore: aidefence 2.3.0 surface in ruflo-aidefence/-browser/-federation READMEs
- chore: bulk-update plugin contract ADR statuses (sweep)

## 0.2.0 — 2026-05-03
- fix: publish @claude-flow/plugin-agent-federation@1.0.0-alpha.3 with ruflo-federation bin
- chore: update ruflo-federation Claude Code plugin for ADR-097

## 0.1.0 — 2026-04-29
- feat: add 10 new ruflo plugins, optimize all 32, add READMEs and user guide
- feat: ruflo-federation native plugin, registry entry, README overhaul
