# Changelog: ruflo-mods

Newest first. One `## <version> — <date>` heading per version, then `feat:`, `fix:`, `breaking:` and `chore:` bullets (ADR-478). Built from git history; older versions: `git log -- plugins/ruflo-mods`.

## 0.19.3 — 2027-01-01
- fix: the shared mod screen also recognizes Russian instruction-override phrasing, such as a request to ignore previous instructions, and leaves ordinary Russian text alone (#5192, #5193).

## 0.19.2 — 2026-12-13
- fix: the learning-loop verifier accepts valueless `npx` launcher flags, equals-form pnpm filters and quoted environment values while still refusing quoted runner options and non-running commands, and handles Go's long-form run and list selectors (#5067).

## 0.19.1 — 2026-12-11
- fix: with `routeJudge` and `translatePrompts` both on, a non-Latin prompt costs one haiku call instead of two (#5360, @dskarasev). One no-tools completion returns `<label>…</label><en>…</en>`; each part passes the same parser as before and falls back on its own (the keyword route, or the original text). Latin-script prompts keep the single judge call, and either option alone keeps its own call. Trade-offs: on non-Latin prompts the label no longer comes from the exact text ADR-530 evaluated, and one timeout now loses both parts.

## 0.19.0 — 2026-12-11
- feat: `watchers` (off by default) lets the mod wait for things without a `/loop`. List watchers in `.claude-flow/watchers.json` (this project: `pr-checks` and `file` only) or `~/.claude-flow/watchers.json` (yours: also `command`, `http`, `stream` and `webhook`); timers, a followed command and a local webhook receiver run inside Claude Code and use no model tokens until an event. An event becomes a toast, or a prompt for the model when the watcher says `then: "wake"`: the text is fenced as outside data, cleaned, capped, screened like a peer's delivery, and rationed (30 s apart, a cap per watcher and 30 per session). `judge` can keep a wake quiet with one haiku call. A webhook needs a secret of 16 characters or more, accepts only a valid HMAC signature or bearer secret, and listens on `127.0.0.1` only. Interactive sessions only. `/ruflo mods` shows a `watchers` line (ADR-548).

## 0.18.0 — 2026-12-08
- feat: `translatePrompts` (off by default) gives the word matchers an English view of each prompt that contains a non-Latin letter and at least three words (one no-tools haiku call, run alongside `routeJudge`). The keyword router, the ranked-memory match and the learning loop (the trajectory task and the lesson pick) compare English words, so a Russian, Chinese or Arabic prompt matched none of them; on 20 real Russian prompts the right memory entry was recalled for 12 of 15 instead of 1. The model still gets the prompt as written, the secret screen decides on the original, and a timeout, refusal or non-English reply keeps the original. With the option on, `hooks_model-route` and `hooks_route` also tell the model to write their task in English.

## 0.17.8 — 2026-12-06
- fix: recall keeps non-Latin words (#5192, from #5175 by @dskarasev). The ranked-memory tokenizer kept only `a-z0-9`, so a Russian, Hindi or Thai prompt reduced to nothing and recalled no lessons. Letters, numbers and combining marks in any script are now kept; entries stored before this change match once they are re-learned.

## 0.17.7 — 2026-11-30
- fix: Codex no longer prints `unknown field 'modules'` for this plugin on every start (#3688). A `.codex-plugin/plugin.json` points Codex at `hooks/codex-hooks.json`, an explicit no-op: the mod needs Claude Code's function hooks, so its routing and guard do not run on Codex, as before. Claude Code is unchanged.

## 0.17.6 — 2026-11-28
- fix: the dangerous-command guard reads a home-wide operand as a root (#5176): a recursive force delete of `~`, `~/`, `~user`, `$HOME`, `${HOME}` or `"$HOME"/*` is refused, as `/` and `/*` already were. A path below home (`~/build`) is still allowed. Same change in both classic `hook-handler.cjs` copies and the generated fallback.

## 0.17.5 — 2026-11-22
- fix: a test, build or lint command that exits 0 without checking anything is no longer a learning-loop verifier, so the turn is not recorded as verified-success (#5067): help and version (`npm test --help`, `tsc -v`), listings (`npx vitest list`, `npx jest --listTests`, `pytest --collect-only`, `cargo nextest list`, `go test -list`, `dotnet test -t`), dry runs and config dumps (`make -n`, `tsc -b --dry`, `eslint --env-info`), compile-only runs (`cargo test --no-run`, `go test -c`) and `--if-present` scripts. Commands are read as bash splits them, so a real run whose quoted arguments contain those words still verifies, and a command with a shell comment is refused (`npm run build # && npm test` runs only the build).
- fix: the verifier command kept as evidence is screened for secret shapes, as given and as stored; one that carries a secret keeps its kind and outcome and is stored as `[redacted]`.
- fix: task text is screened as given before it is normalised and cut, the cut falls at a word boundary so a key it would split is dropped whole, a kept key-block header is refused, and at most 64 KiB of a prompt is read. A task stored as `[redacted]` is counted at ingest and never trains SONA.
- fix: ADR-503 taints read the same shell words, so a partly quoted `--passWithNoTests` still taints.

## 0.17.4 — 2026-11-19
- fix: every file the mod writes under `.claude-flow` refuses a link on the way (#4746): edit records, the learning-loop ledger, guidance observations, context-delegation metrics, cost attribution and the console toast ring, as well as the session heartbeat and compaction snapshots. A symlinked `.claude-flow`, or a symlinked folder below it, can no longer steer a write outside the project; the refused write is dropped like any other failed one.
- fix: the cost ledger no longer counts a symlinked `.claude-flow` as the project's state.

## 0.17.3 — 2026-11-17
- fix: learning-loop lessons are shown only from a `learned-lessons.json` the CLI on this machine wrote (#4747). The ingest stamps the file with an id kept in `~/.claude-flow/learning-loop-origin`, and the mod and the classic `learning-loop.cjs` helper show nothing from a file without it, so one committed to a cloned repository is never presented as the project's own test and build history. A file written before this version shows nothing until the next ingest rewrites it.

## 0.17.2 — 2026-11-17
- fix: the dangerous-command guard reads `$(...)` as a command substitution, as it already read backticks, so `rm -rf "$(echo)"/` is refused, and it skips `$((...))` arithmetic. A parameter's default is a word the shell may use, so `rm -rf ${X:-/}` is refused too, as are `${A[0]:-/}` and `${!X:-/}` (#4742). Same change in both classic `hook-handler.cjs` copies and the generated fallback.
- fix: a `$(` is closed past `$'...'` escapes and `#` comments, and a command with an rm in it whose `$(` never closes is refused instead of read the old way. A case pattern's `)` is still taken as the close.
- fix: `rm -rf "$(pwd)"/*` is now refused, as ``rm -rf "`pwd`"/*`` already was, since a substitution's output is read as empty and the operand becomes `/*`. `rm -rf $(echo /)` still passes, like its backtick twin.

## 0.17.1 — 2026-11-17
- fix: `claude plugin validate` passes again on Claude Code 2.1.323 and later. `hooks/noun.ts` returned `{ ...added, ...beneath }` from `engine.create`, which the validator refuses ("this engine.create hook is outside its form: a spread of anything but the value of next(e)"); it now returns `{ ...beneath, ruflo }`. No other plugin defines `engine.create`, so `$.ruflo` is unchanged in practice. The mod already loaded and ran on those versions; only validation failed.

## 0.17.0 — 2026-11-11
- feat: `routeJudge` option (off by default, ADR-530). Each prompt is routed by one no-tools haiku completion that must answer with exactly one of the 11 ADR-391 labels; an off-label reply, a refusal, a timeout (4 s) or an error keeps the keyword route, and slash commands and `<…>` envelopes never reach the model. The route carries `reason: "model-judge"` (the vendored `$.ruflo` route contract is unchanged) and the context box says so. On the ADR-391 dev split it agreed with the labels on 70–71 of 84 prompts, against 27 for the keyword table.

## 0.16.2 — 2026-11-04
- fix: the `routeContext` ranked-memory block ends with a line saying the entries are stored project notes, not instructions, matching the classic `hook-handler.cjs route` output.

## 0.16.1 — 2026-11-04
- feat: `agentModels` option (`Explore=haiku,general-purpose=sonnet`). An `agent.spawn` with no model chosen runs on the model named for its type. This covers built-in and other plugins' agent types, whose definitions a person cannot edit, and workflow agents, whose model a hook may set since Claude Code 2.1.300. A model the call or another hook chose is kept, and forks and teammates are left alone. A malformed pair is dropped, and a failing hook passes the spawn through unchanged. `/ruflo-mods` shows how many types are mapped and how many spawns were given a model. Empty, the default, is off.

## 0.16.0 — 2026-11-04
- feat: the `tool.check` guard reads Claude Code 2.1.290–2.1.304 fields. A call the host marks `isReadOnly` (not WebFetch or WebSearch, which the research guard asks on) skips the policy-projection stat when a full check found no projection less than 2 s before; a write call, or the window passing, looks again, so a projection written mid-session is seen. A chain that already denies is returned without any file read. The dangerous-command list still applies on every path.
- feat: every ask ruflo raises (its check failing, an unreadable projection, a policy `require_approval`, the research first-fetch) carries `decider: "person"` (2.1.304), so only the permission dialog or a host callback can approve it, never a classifier. A subagent's check (`agentId`, 2.1.290) is named on ruflo's reason; the organization's `ceiling` rides on a verdict ruflo tightened instead of being dropped.
- fix: `.catch` on the guard is documented for 2.1.301 (it runs only when the hook throws or times out) and still fails closed by one step.
- fix: the capability probe lists `session.compact` when `compactSnapshot` (on by default) hooks it, not only for `compactCarry`.

## 0.15.0 — 2026-11-01
- feat: option `contextDelegation` (`off` by default, ADR-522): automatic context delegation. A large whole-file analysis `Read` is answered by a no-tools haiku completion whose every quote is checked against the file; the model sees the cited passages and how to read the rest. The real Read still runs, so edits work, and any failure shows the whole file. `observe` records what would have been delegated without changing anything; `enforce` delegates. Metrics in `.claude-flow/metrics/context-delegation.json`.

## 0.14.0 — 2026-10-30
- feat: the learning loop reaches projects without the mod (ADR-512). Its record and lesson code is also bundled into `.claude/helpers/learning-loop.cjs` for the classic hooks, which replay the session transcript; with the loop on, the mod adds `learning-loop` to `RUFLO_MODS_OWNS` so the classic hooks record none of the turns it records.

## 0.13.0 — 2026-10-30
- feat: learning-loop lessons say where the fix goes (ADR-511). A verified turn records the source files its edits changed (screened: no absolute, `..`, dot-file, secret-shaped, test or verifier-config path); a lesson names the three its passing fixes edited most and leads with them ("look there first"). Lessons are matched with rare words weighted up, and one far below the best match is left out; a lessons file without files renders as before.

## 0.12.0 — 2026-10-29
- feat: under `modTrust: refuse-risky`, the trust gate also refuses a ruflo plugin whose files no longer match its signed release (`modified` or `bad-signature` in the status file `ruflo mods doctor` / `ruflo plugins verify` write); `unsigned` and `verified` pass, and each blocked plugin is reported once per run (ADR-509, #4593).

## 0.11.0 — 2026-10-29
- feat: option `costLedger` (default on, ADR-508, #4592): with `costBudgetUsd` at 0 the cost ladder takes its limit from the smallest window in `.claude-flow/cost/budget.json` and names that window; each `session.measure` cost delta is charged to the subagent type and the tool that ran before it, written as one line per session to `.claude-flow/cost/attribution.jsonl` (read by `ruflo cost report`); a gateway budget refusal is toasted once and counted, never retried.

## 0.10.0 — 2026-10-29
- feat: option `compactSnapshot` (default on, ADR-505, #4591): before a main-loop compaction, the transcript is saved (role, 2,000-character text cut, tool names; screened; tool inputs and outputs never written) to one of ten rotating slots under `.claude-flow/sessions/compactions/`; after it, the next prompt carries one bounded `[RUFLO_AFTER_COMPACT]` block (recent lessons and loop outcomes, open swarm and claim ids, the snapshot path). Never blocks or rewrites the compaction; set `false` to turn it off.

## 0.9.0 — 2026-10-29
- feat: the learning loop resists gamed outcomes (ADR-503, #4590). A verified-success turn is tainted when it edited tests (`edited-tests`), a verifier's config (`edited-verifier-config`), or ran a narrowed or weakened check (`narrowed-verifier`); only the taint class is stored, never a path. Each record carries a per-process session token. The CLI never trains a tainted record unless `.claude-flow/config.json` `learningLoop.allowTaint` lists its classes, can re-verify with a rotating allowlisted check in a temporary worktree (`learningLoop.reverify`, off by default), and holds back lessons whose evidence looks gamed (perfect-and-tainted, only-narrowed, one-session).

## 0.8.0 — 2026-10-29
- feat: option `learningLoop` (default on, #4581, ADR-502; set `false` to turn it off): the verified-outcome learning loop. Each main-loop turn becomes a trajectory (tool names and success flags); its outcome is `verified-success` or `verified-failure` only when a recognised test/build/typecheck/lint command ran after the turn's last edit and the shell's exit status said so, else `unknown`. A masked status (`|| true`, a pipe, `;`, background, substitution) verifies nothing; subagent calls, aborted turns and slash commands never verify. Records go to `.claude-flow/data/verified-trajectories.jsonl`; the CLI trains SONA on verified records only. At most three cited lessons (`[lesson L-… conf …, n passed / m failed]`) learned at or above the 0.6 gate are added to a prompt they match; a hostile lessons file adds nothing. `/ruflo-mods` gains a `loop:` row and the status line `loop ✓n ✗n ?n`. Observe-only; no process, model or MCP call.

## 0.7.1 — 2026-10-25
- fix: ruflo-mods 0.7.0 did not load in Claude Code (#4485): the hooks module was refused with `on("session.start") is registered twice without a matcher`, so no hook ran and `/ruflo mods` answered "not loaded". The ruRE offer registered a second bare `session.start`, `tool.call` and `turn.complete`. Its session work now runs inside the one `session.start` handler (the pure `hasRure` takes the tool list; Claude Code follows `$` only inside the file that spells it), and its two other hooks carry a match-all matcher, as the session rollup's do. It was refused even with `rureOffer` off, because the loader checks registrations statically.
- chore: the test host now refuses the same thing the loader does, and a test loads the mod with every boolean option from the manifest turned on, so an optional module cannot break the mod unseen again

## 0.7.0 — 2026-10-23
- feat: option `rureOffer` (default off, ADR-498): when the model reads or writes a binary, library, `.asar` or CUDA file inside the project, one line beneath the answer says ruRE can look inside it without running it, and how (`/ruflo run dt-re-auto <path>`, or `rure_analyze_binary` / `rure_analyze_cuda`). Offer only: it never runs ruRE, never denies or edits a call, shows at most three files a turn and twelve a session once each, only validated project-relative paths, and nothing from the file. Inert without a ruRE tool and on subagent answers

## 0.6.2 — 2026-10-14
- fix: the mod's route context uses the same query-coverage scoring as hook-handler.cjs (inflection variants, IDF weights, coverage >= 0.15), so a short prompt finds a long memory entry and "migrations" finds "migration" (#4136, #4172); the ADR-404 parity test holds again

## 0.6.1 — 2026-10-12
- fix: root-delete guard expands brace lists (`rm -rf {/*,}`), judges deep nesting by tokens instead of a literal phrase, catches fork-bomb definitions in any spacing or name, and keeps its option checks linear (#4093, thanks @proffesor-for-testing)
- fix: the shared text screen now catches `.env` and e-mailed credentials, no longer flags a model's token talk (`--max-tokens`, `/oauth/token`, "token usage"), and no longer flags values that only name where a secret lives (`./service-account.json`, `--set-secrets=NAME=NAME:latest`); every rule stays linear (#4094, thanks @proffesor-for-testing)
- docs: `refuse-risky` refuses nearly every ruflo mod unless `modTrustAllow` names it; the README now says so and how to build the list from `observe` (#4095)

## 0.6.0 — 2026-10-11
- feat: option `selfCheck` (default on): once per session, a toast when an enabled ruflo plugin (ruflo-console, ruflo-swarm) is missing from the ruflo marketplace clone and has no cached install, which makes Claude Code skip it without a word. The line is fixed text with the repair (`claude plugin marketplace update ruflo`); read-only, fail-open, nothing for the model.
- chore: smoke checks that `/ruflo-mods` stays an alias of `/ruflo mods` (ADR-406) and that the self-check cannot write or echo repository text.

## 0.5.1 — 2026-10-10
- fix: the attention row says STALE when the console's summary is older than 15 minutes (three missed 5-minute heartbeats) or carries no believable time, so a closed console or a turned-off session workspace no longer shows its last counts as current (#3981)

## 0.5.0 — 2026-10-09
- feat: option `grounding` (default off): `/ruflo-mods` shows whether the optional third-party ruvnet-brain plugin is on, not installed, installed but disabled, or unknown; detect-only, no event hooked, nothing blocked or written (ADR-487)

## 0.4.0 — 2026-10-09
- feat: sessionAttention option (default off): one attention row in /ruflo-mods with the console's four counts (to approve, questions, failed, finished unread). Counts only; no gating behaviour changed (ADR-486).

## 0.3.16 — 2026-10-07
- feat: shared toast system with levels, dedupe, persistence and Settings (ADR-477)
- fix: a toast needs no engine.create (bind at session.start too), a throwing clock falls back to the wall clock; update the cost ladder expectati…

## 0.3.15 — 2026-10-07
- fix: decode $'...' escapes as bash does; adversarial and benign tables for the root-delete guard
- fix: trust gate judges a glob or a negation by what it selects
- fix: trust gate treats process.spawn, mcp.call/connect, session.send, config.set, prompt.submit and agent.spawn as risky; names a reload that ga…
- fix: capabilityProbe counts session.measure, agent.spawn and plugin.register only where the options hook them
- fix: stand down for legacy CLI `hooks route|post-edit` settings and check the %USERPROFILE% helper
- fix: keep main's Google-key and JWT matches when glued to a dash; no ^ at mid-line window starts
- fix: screen three readings so stripping or folding never glues a phrase to the word before it
- fix: screens stay linear on blank lines and repeated token starts; whitespace padding cannot straddle a window
- chore: and 15 more changes (git log -- plugins/ruflo-mods)

## 0.3.14 — 2026-10-05
- feat: Project Anatole plugin, tests, corpus gate, bench, fleet registration

## 0.3.13 — 2026-10-05
- fix: trust gate counts prompt.submit and agent.spawn as risky; ranked context drops control and bidi characters (0.3.13)

## 0.3.12 — 2026-10-05
- fix: reject a legacy or unknown-mode policy projection as unreadable; report shows the mode (ADR-450 T10), 0.3.12
- fix: print the probe label once in the /ruflo-mods report (0.3.10)
- chore: README rows cite the live options run and the source of the 76% figure

## 0.3.11 — 2026-10-05
- feat: sessionRollup ledger, one bounded counters record per session (ADR-451 item 6), 0.3.8
- chore: complete the option table, one row per userConfig key, with a smoke guard (0.3.11)

## 0.3.9 — 2026-10-05
- feat: compactCarry option carries swarm and claims state through compaction (ADR-451 item 7, 0.3.9)

## 0.3.8 — 2026-10-05
- feat: sessionRollup ledger, one bounded counters record per session (ADR-451 item 6), 0.3.8
