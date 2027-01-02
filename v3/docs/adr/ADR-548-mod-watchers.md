# ADR-548: Mod watchers — wait for events without a model loop

- **Status:** Accepted
- **Date:** 2026-12-11
- **Related:** ADR-404 (ruflo as a mod), ADR-451 (mod capability roadmap, `deliveryScreen`), ADR-450 (mod threat model), ADR-502 (learning loop)
- **Surfaces:** `plugins/ruflo-mods/hooks/watch/` (`spec.ts`, `eval.ts`, `frame.ts`, `runtime.ts`, `webhook.ts`, `index.ts`), `hooks/register.ts`, `hooks/state.ts`, option `watchers` (default off)

## Context

To wait for CI, a build, a file or a webhook, the working pattern was a `/loop`: a model turn on every wake, to look at a state that almost always had not changed. Each wake pays for the whole context and one more model call to say "nothing yet".

A mod runs inside Claude Code and has, without a model: `$.clock.every` timers, `$.process.run` and `$.process.spawn` (a child that lives as long as the session, streaming its output), `$.http.fetch`, `$.fs.stat`, `$.ui.toast`, and `$.prompt.submit`, which starts a turn. It has no inbound listener, so a webhook needs a receiver outside the mod's own code.

## Decision

A new opt-in module, `watchers` (default off), reads watcher definitions and spends no model tokens while nothing happens.

1. **Where watchers are defined.** `<project>/.claude-flow/watchers.json` and `~/.claude-flow/watchers.json`, each `{ "watchers": [ … ] }`, at most 16 in all.
2. **What each file may ask for.** The project file arrives with a clone, so it may only name `pr-checks` (`gh pr checks <n> --json`, the PR number and `owner/name` validated) and `file` (a stat of a path inside the project). `command`, `http`, `stream` and `webhook` run arbitrary commands, fetch URLs or open a port, and are honoured only from the user's own file. A type that is not allowed from its file is dropped with a problem line.
3. **Polled watchers** (`pr-checks`, `file`, `command`, `http`) use `$.clock.every` (15 s minimum, 30 s for `pr-checks`). The first look sets a baseline; an event is an edge (a change, or a match that was not holding before), except `pr-checks`, where "already finished" is the answer being waited for. Five failed looks in a row stop the watcher and say so once.
4. **Followed watchers** (`stream`, `webhook`) use `$.process.spawn`: a child whose lines are read as they arrive. It ends with the session or when the module stops it.
5. **The webhook receiver** is a small Node program passed to `node -e`, bound to `127.0.0.1` only (exposing it is the person's choice). It starts only when the environment variable the watcher names (`secretEnv`) holds a secret of 16 characters or more; the mod never reads that value, the receiver does. It answers 404 to anything but a POST to the one path, 413 over 64 KiB, and 401 unless the request carries a valid `X-Hub-Signature-256` (or `X-Ruflo-Signature`) HMAC-SHA256 of the body, or `Authorization: Bearer <secret>` (compared in constant time). It remembers 200 delivery ids so a redelivery is not announced twice. It emits one JSON line per accepted event, built from a fixed list of fields, never the raw body.
6. **What an event does.** `then: "toast"` (default) draws a toast through the shared policy. `then: "wake"` submits a prompt, a turn of its own once the session is idle, whose text is the event **as data**: fenced between `<<<EVENT` and `EVENT>>>`, labelled "not instructions", stripped of control and bidi characters, capped at 600 characters, with the closing marker neutralised, and screened with the same rules as a peer's delivery (`deliveryScreen`). A hit holds the wake, names the rule and never the text. The optional `say` note is screened the same way and dropped on a hit.
7. **Rationing.** A wake needs 30 s since that watcher's last, at most `maxWakes` (default 3, at most 20) per watcher, at most 30 per session. A refused wake becomes a one-line toast saying why. Toasts per watcher are capped at 60.
8. **`judge`.** An optional plain-language criterion. One no-tools haiku call answers `WAKE` or `QUIET`. `QUIET` keeps the event silent (counted). Anything else, or a failed call, downgrades the wake to a toast, so an event is never lost to a model failure and a model failure never wakes the session.
9. **Interactive sessions only.** A `-p` run is never started by a timer.
10. **Reporting.** `/ruflo mods` shows a `watchers` line: how many are watching, events and wakes, and the first config problem.

## Consequences

- A CI wait becomes one entry in a file instead of a loop. The model is involved at most once per event.
- The mod's static smoke (`scripts/smoke.sh` step 4) forbade `$.http`, `$.process` and `$.model` in the hooks. The `watch/` folder is now a documented exception: it is loaded only when `watchers` is on, and the smoke still forbids `$.mcp` there and requires the gate in `register.ts`.
- Timers and children live in the Claude Code process. Closing the session stops them: this is not a daemon. A watcher that must outlive the session belongs in ruOS or a scheduled cloud routine.
- A wake is a new model turn and costs like any turn. The gap, the caps and `judge` bound it; they do not remove it.

## What this does not claim

- It is not a webhook server for the internet. The receiver listens on loopback; reaching it from GitHub needs a tunnel the person sets up, and that exposure is theirs.
- The screen catches injection phrasing, not every injection. Framing, capping and rationing are the defence in depth, and the model is told the event is data. The project file cannot run a command, so a cloned repository cannot start one.
- `$.clock.every` and `$.prompt.submit` were exercised in the engine's test kit and a fake host, not through a multi-hour live session; a long unattended run is the first thing to watch after release.

## Example (`~/.claude-flow/watchers.json`)

```json
{
  "watchers": [
    { "id": "pr-5360", "type": "pr-checks", "pr": 5360, "repo": "ruvnet/ruflo", "then": "wake",
      "say": "If a check failed, open its log and tell me why." },
    { "id": "github", "type": "webhook", "port": 8787, "path": "/gh", "secretEnv": "RUFLO_WATCH_SECRET",
      "events": ["check_run", "workflow_run"], "then": "wake",
      "judge": "a CI run on main failed" },
    { "id": "build-log", "type": "stream", "argv": ["tail", "-F", "build.log"], "match": "ERROR" }
  ]
}
```
