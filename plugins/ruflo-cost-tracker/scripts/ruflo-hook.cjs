#!/usr/bin/env node
/**
 * ruflo-hook.cjs — cross-platform Windows shim for cost-tracker's Stop hook (#2132)
 *
 * The cost-tracker hooks.json declares `"_platform": "posix"` because its
 * Stop hook uses bash:
 *
 *   /bin/bash -c 'TRACK_QUIET=1 node "${CLAUDE_PLUGIN_ROOT}/scripts/track.mjs" >/dev/null 2>&1 || true'
 *
 * On Windows, `ruflo init` writes a `.claude/settings.json` that overrides
 * the Stop hook to invoke this shim instead — `node ruflo-hook.cjs` —
 * so cost tracking continues to capture session data without bash.
 *
 * Behaviour mirrors the bash hook:
 *   1. Reads the hook event payload from stdin (best effort) and takes the
 *      transcript of the session that fired the hook from it.
 *   2. Spawns track.mjs for that transcript, in the project root, with
 *      TRACK_QUIET=1 and swallows all output.
 *   3. Always exits 0 — telemetry is best-effort, must NEVER block a turn.
 *   4. Times out at 30s so a hung track.mjs can't stall session shutdown.
 *   5. If the spawn itself errors, times out, or exits non-zero, that
 *      failure is appended to the shared diagnostic log (_diagnostic-log.cjs,
 *      #3227) — still without ever changing the always-exit-0 contract.
 *
 * Usage: node ruflo-hook.cjs [hook-args ignored]
 */

'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function done() {
  process.exit(0);
}

// Reading the event also drains stdin, so the pipe doesn't EPIPE on the parent
let event = null;
try {
  event = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch {
  /* no payload, or not JSON */
}

/**
 * The transcript of the session that fired this hook. Left to itself, track.mjs
 * takes the newest one of its directory: none, an old one or another session's.
 * Claude Code names the file <session_id>.jsonl. Any other name is another
 * host's (Codex: rollout-*.jsonl), which track.mjs cannot read.
 */
function eventTranscript() {
  const file = event?.transcript_path;
  return typeof file === 'string' && path.basename(file) === `${event.session_id}.jsonl` ? file : undefined;
}

/**
 * The directory the session started in, as in ruflo-core's shim (#4176): Claude
 * Code runs hooks where Claude last `cd`ed to. undefined keeps the process cwd.
 */
function projectCwd() {
  const dir = process.env.CLAUDE_PROJECT_DIR;
  if (!dir || !path.isAbsolute(dir)) return undefined;
  try { return fs.statSync(dir).isDirectory() ? dir : undefined; } catch { return undefined; }
}

// CLAUDE_PLUGIN_ROOT is set by Claude Code; fall back to this script's parent
const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT
  || path.resolve(__dirname, '..');
const trackScript = path.join(pluginRoot, 'scripts', 'track.mjs');

if (!fs.existsSync(trackScript)) {
  // Plugin layout drifted — exit clean, never block the turn
  done();
}

const env = { ...process.env, TRACK_QUIET: '1' };
const transcript = eventTranscript();
if (transcript && !env.TRACK_SESSION && !env.TRACK_CWD) env.TRACK_SESSION = transcript;

const result = spawnSync(process.execPath, [trackScript], {
  cwd: projectCwd(),
  env,
  stdio: 'ignore',
  timeout: 30_000,
});

if (result.error || result.status !== 0 || result.signal) {
  try {
    const { logFailure } = require('./_diagnostic-log.cjs');
    logFailure({
      source: 'ruflo-hook.cjs',
      reason: result.error
        ? result.error.message
        : result.signal
          ? `signal ${result.signal}`
          : `exit ${result.status}`,
    });
  } catch {
    // Diagnostic logging must never block the Stop hook — swallow and continue.
  }
}

done();
