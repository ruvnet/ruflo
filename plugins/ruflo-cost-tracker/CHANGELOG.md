# Changelog: ruflo-cost-tracker

Newest first. One `## <version> — <date>` heading per version, then `feat:`, `fix:`, `breaking:` and `chore:` bullets (ADR-478). Built from git history; older versions: `git log -- plugins/ruflo-cost-tracker`.

## 0.31.12 — 2027-01-01
- fix: the Stop hook records the session that fired it, in the project's memory store. It took the newest transcript of the directory it ran in: none or an old one after Claude had `cd`ed into a subfolder or with `CLAUDE_CONFIG_DIR` set, and another session's while two worked in one project.

## 0.31.11 — 2026-12-31
- fix: the advisor compares Opus 5 sub-agents with Sonnet 5.5 instead of Sonnet 5 (#5169). The two cost the same except for cache reads, which are half the price on Sonnet 5.5, so a saving over $1 could stay under the advisor's cutoff.

## 0.31.10 — 2026-12-31
- fix: Claude Opus 5.6 and Sonnet 5.6 have their own price-book rows and advisor targets. Without them they were priced as the pre-5 models, Opus 5.6 at $15 / $75 instead of $4 / $20, so a session that had spent a quarter of its budget could report HARD_STOP.
- fix: an unlisted later Opus or Sonnet falls back to the current list price, as Fable does, still marked approximate.
- docs: Sonnet 5.5 cache reads in REFERENCE.md are $0.10, as in the price book.

## 0.31.9 — 2026-12-31
- fix: `track` and `session` count a session's sub-agents, whose transcripts Claude Code keeps in `<session>/subagents/`. Their cost was missing from the stored record, so `budget check` could let more spawns through after the budget was spent. The multi-provider ledger already counted them. A session stored before this keeps its old total until it is tracked again.

## 0.31.8 — 2026-12-29
- perf: session reports read the namespace with one `memory export` instead of one CLI call per session, falling back to per-key reads when export is unavailable (30 sessions: 16.9 s to 0.55 s).

## 0.31.7 — 2026-12-26

- fix: budget, summary, conversation, burn, anomaly, projection, counterfactual, export and federation read every row of their namespace. `memory list` returns the newest 20 unless given `--limit`, so totals stopped at 20 sessions, and a budget set before the last 20 sessions was reported as "no budget configured" with exit 0. `scripts/test-list-all-rows.mjs` guards it.
- fix: a `memory list` whose JSON cannot be parsed is an error, like a failed one (#4711), instead of an empty namespace.

## 0.31.6 — 2026-12-13

- Quote the skill `description` so YAML loaders read it as one string; an unquoted `: ` made the skill fail to load (#5384 by @dajiaohuang).

## 0.31.5 — 2026-11-28
- fix: each Claude version has its own row in `data/prices.json` (as of 2026-11-28), so it no longer falls through to a family row priced at another version's rates (#5169). Opus 4.5 to 4.8 were priced at the Opus 4.1 rates (3x too high). Opus 5 was priced at the Opus 5.5 rates, Fable 5 and 5.2 at the 5.1 rates, and Haiku 5.5 at the Haiku 3 fallback. Sonnet 5.5 cache reads are now 0.10. Dashed and dotted ids (`claude-opus-4-8`, `anthropic/claude-opus-4.8`) both resolve. An unlisted Fable version uses the Fable 5.2 rates, flagged approximate. The advisor's downshift map covers every new row, and Sonnet 5 and 5.5 now downshift to Haiku 5.5. `scripts/test-price-book-5169.mjs` checks the rows against literal rates from the pricing page.
- fix: Haiku 5.5 is priced by prompt length. A request whose prompt (input plus cache reads and writes) is over 100,000 tokens pays the higher rates (new `long_prompt` field). `counterfactual.mjs` works on aggregated tokens and cannot apply this.
- fix: `track.mjs` and `session.mjs` price each response at its own model's row, not one rate per tier, and price 1-hour cache writes at the 1-hour rate when the transcript splits them.
- fix: `bench.mjs` prices its Opus 4.7 baseline at $5 / $25.

## 0.31.4 — 2026-11-26
- fix: Fable sessions are priced at the `fable` rates in `data/prices.json` instead of being recorded as tier `unknown` at $0 (#5121). `scripts/test-fable-pricing-5121.mjs` guards it.

## 0.31.3 — 2026-11-09
- fix: `scripts/compact.mjs` exits once its output has been flushed. With a patched agentic-flow (>= 2.0.14, GHSA-vcv2-r9jh-99m5) the ReasoningBank backend leaves a timer alive, so the script printed its result and then never exited. `scripts/smoke-compact-exit.mjs` guards it.

## 0.31.2 — 2026-11-05
- fix: `cost-health` resolves an npx CLI once before starting its four subchecks in parallel. With a cold npm cache, four concurrent first installs raced in one `~/.npm/_npx` directory and left a broken install (#4711). Skip with `HEALTH_SKIP_WARMUP=1`.
- fix: budget, burn, anomaly and projection report a failed `memory list` as an error (exit 2, with the CLI's stderr) instead of treating it as no data, which showed "no budget set" (#4711).

## 0.31.0 — 2026-10-29
- docs: `/ruflo-cost` documents the budget file and `ruflo cost budget set|export --gateway litellm [--apply]` and `ruflo cost report` (ADR-508, #4592).

## 0.30.0 — 2026-10-29
- chore: operational skills are user-invoked only (`disable-model-invocation: true`) and long skill/command descriptions are cut to one sentence, so they cost less prompt on every turn (ADR-507, #4588). Every skill is still available as `/<skill>`.

## 0.29.0 — 2026-10-29
- feat: `openrouterApiKey` is a `userConfig` option with `sensitive: true` (ADR-506, #4587): entered masked, kept in the platform credential store, read through `readSecret` before the `OPENROUTER_API_KEY` environment fallback; never logged or put on a command line.

## 0.28.3 — 2026-10-24
- fix: `ledger.mjs`, `advise.mjs` and `local-cost.mjs` do nothing on Windows: they ran only when `import.meta.url === "file://" + argv[1]`, which is never true there (`file:///C:/…` against `C:…`), so every call exited 0 with no output. They now compare against `pathToFileURL(argv[1])`.
- fix: `ledger.mjs --project` takes a drive-lettered path, and the project filter matches Windows paths ignoring separator style and drive-letter case, so the ruflo console's mission spend works on Windows.
- chore: `scripts/smoke.sh` builds its root with `pwd -W` under Git Bash, so a Windows `node` can open the paths it is given (5 steps failed there before).

## 0.28.2 — 2026-10-12
- fix: a failed Stop-hook telemetry write is logged to ~/.claude-flow/logs/cost-tracker-failures.log (capped at 512 KB, rotated to the newest 200 lines) instead of being discarded; the hook still never blocks a turn (#3227, #4078, thanks @nicholas-ruest)

## 0.28.1 — 2026-10-11
- fix: cost-analyst uses `neural train --pattern optimization` (there is no `--pattern-type`, and `cost-optimization` is not a valid pattern) and drops the invalid `--train-neural` post-task flag
- fix: `cost workers` and the analyst call `hooks_worker-status({ includeCompleted: true })` and pick out the optimize and benchmark entries (the tool has no worker-name filter)
- fix: cost-track verification call written as a real memory_search call; cost-federation ADR link repaired; smoke expectation corrected to 63

## 0.28.0 — 2026-10-08
- feat: read Grok CLI sessions (usage.json) into the cost ledger (`--provider grok`)
- fix: Grok prices are list prices and are flagged approximate in the ledger output (subscription billing may differ)

## 0.27.2 — 2026-10-07
- fix: run the installed ruflo CLI before `npx @claude-flow/cli@latest` in cost-tracker, adr and metaharness
- chore: 3.55.0 versions, leaf pins, lockfiles, plugin bumps, changelog

## 0.27.1 — 2026-10-04
- feat: missions Claude knows about, gate evidence, mission spend and a loop manager (ADR-443)
- feat: mission spend (ledger --from/--to/--project, mission-cost module and rows)
- fix: replace every | in the model label (CodeQL js/incomplete-sanitization)

## 0.27.0 — 2026-10-04
- feat: multi-provider cost ledger, price book, advisor and Cost page (ADR-437)

## 0.26.3 — 2026-07-29
- fix: Codex hooks.json schema + PreToolUse verdict compat
- fix: re-anchor #1862 marker + refresh manifests after #2721
- fix: make ruflo-core/ruflo-cost-tracker hooks Windows-native

## 0.26.2 — 2026-07-16
- fix: harden hooks, statusline, security, and plugin MCP integration
- fix: preserve memory JSON across Windows npx
- chore: confirm npx installs in fixtures
- chore: prepare stable Ruflo 3.32.1

## 0.26.1 — 2026-07-16
- fix: ship stable Windows-safe Ruflo integration
- fix: add Windows shim ruflo-hook.cjs (#1902/#1903/#1904, #2132)
- chore: darwin-plugins iter 3 — ruflo-cost-tracker: fix subcommand count heading (20→23)
- chore: darwin-plugins iter 2 — ruflo-cost-tracker: dedupe 'budget' keyword in plugin.json

## 0.26.0 — 2026-06-16
- feat: wire codemod benchmark into cost-trend (ADR-143 follow-up)
- feat: split cli into cli-core (lite) + cli (umbrella) — alpha.5
- fix: spawnSync npx ENOENT on Windows
- fix: resolve from anywhere + free HEALTH_PORT (#1930)
- fix: ruflo-cost-tracker encodeProjectPath handles Windows backslash + drive colon
- chore: v3.11.0 — router ADR-148/149 + cost-tracker observability + fleet audits
- chore: bulk-update plugin contract ADR statuses (sweep)

## 0.16.1 — 2026-05-05
- chore: consistency audit — agent + README mention all 13 skills (v0.16.1)
