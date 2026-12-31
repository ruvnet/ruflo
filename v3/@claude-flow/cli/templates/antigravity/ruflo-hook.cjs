#!/usr/bin/env node
/**
 * ruflo-hook.cjs — cross-platform Node.js port of ruflo-hook.sh (#2132, #2721)
 *
 * The bash shim (ruflo-hook.sh) works on Mac/Linux but fails outright on
 * native Windows: hooks.json wrapped it in `/bin/bash -c '...'`, and
 * `/bin/bash` is not a valid Windows path — Codex/Claude Code report
 * "PreToolUse hook (failed) — exit code 1" on every tool call (#2721).
 *
 * This file is now the ONLY hook implementation `hooks.json` invokes, on
 * every OS (see the `node -e` bootstrap command in ../hooks/hooks.json).
 * It replicates, in pure Node with no shell/jq dependency:
 *   - modify-bash / modify-file  (PreToolUse)  — best-effort CLI call, then
 *     emit `{"permission":"allow"}` for Cursor/Claude compatibility. Codex
 *     plugin hooks are detected by their Codex-specific PLUGIN_ROOT /
 *     PLUGIN_DATA variables, falling back to the `turn_id` field Codex
 *     always includes in the hook event JSON, and intentionally receive
 *     empty stdout: a bare Cursor permission object is not valid Codex
 *     hook JSON and is rejected with "hook returned invalid pre-tool-use
 *     JSON output" (#2816, #2856).
 *   - post-command / post-edit  (PostToolUse/Failure)  — parse the hook event JSON
 *     from stdin (no jq), extract the same fields the bash version pulled
 *     with jq, and forward them as CLI flags.
 *   - precompact-manual / precompact-auto  (PreCompact) — static guidance
 *     text, no CLI call at all (matches the bash version's plain echoes).
 *   - session-end  (Stop) — forwarded as-is, same flags as before.
 *
 * Shared behaviour:
 *   1. Prefers a locally installed `ruflo` or `claude-flow` binary.
 *   2. Falls back to `npx --prefer-offline ruflo@latest`.
 *   3. ALWAYS exits 0 — hook subcommands are best-effort telemetry; a
 *      failure must never surface an error or block a turn.
 *   4. Swallows all stdout/stderr from the invoked CLI.
 *
 * Usage: node ruflo-hook.cjs <hook-subcommand>
 *   (invoked via the `node -e` bootstrap in hooks.json, which resolves
 *   this script's path from `process.env.CLAUDE_PLUGIN_ROOT` — no shell
 *   env-var expansion needed, so there is no `${VAR}` vs `%VAR%` split)
 */

'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

/** Exit 0 unconditionally — hooks must never block a turn */
function done() {
  process.exit(0);
}

/** Case-insensitive env lookup — Windows env keys are not case-stable. */
function envValue(env, name) {
  const key = Object.keys(env).find((c) => c.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

/**
 * Where the npx fallback resolves ruflo from: the plugin's data dir or the
 * user's home, never the cwd (the opened project). `--prefix` only changes
 * package resolution; the CLI still runs with the project as its cwd.
 */
function npxPrefix(env = process.env) {
  return envValue(env, 'CLAUDE_PLUGIN_DATA') || envValue(env, 'PLUGIN_DATA') || require('os').homedir();
}

/**
 * #4176: run the CLI from the project root, not from wherever the session's
 * shell last `cd`ed to. Claude Code keeps a `cd` across Bash calls, so without
 * an explicit cwd every hook spawned the CLI inside a subdirectory and the CLI
 * wrote .claude-flow/ and proven-config state there. CLAUDE_PROJECT_DIR is the
 * host's own statement of the project root; anything that is not an existing
 * absolute directory is ignored (the CLI then keeps the process cwd, as before).
 */
function projectCwd(env = process.env) {
  const dir = envValue(env, 'CLAUDE_PROJECT_DIR');
  if (!dir || !path.isAbsolute(dir)) return undefined;
  try { return fs.statSync(dir).isDirectory() ? dir : undefined; } catch { return undefined; }
}

/**
 * #4128: telemetry must not sit on the tool path. Measured 0.9 s per PreToolUse
 * and 1.5-4 s per PostToolUse (a cold CLI start each time). Unless a test asks
 * for the synchronous path (RUFLO_HOOK_DEBUG_STDOUT=1 or RUFLO_HOOK_SYNC=1) the
 * CLI is started detached and the shim returns at once. Two guards keep that
 * from becoming a process storm in a tool-call burst: a small slot table (the
 * default of 4 concurrent telemetry CLIs, RUFLO_HOOK_MAX_PARALLEL to change it;
 * over the cap an event is dropped, because this is best-effort telemetry) and a
 * 0600 temp file that carries the event JSON to the child's stdin, so the shim
 * can exit without waiting for a pipe to drain.
 */
function backgroundEnabled(env = process.env) {
  if ((envValue(env, 'RUFLO_HOOK_DEBUG_STDOUT') || '') === '1') return false;
  return !/^(1|true|yes|on)$/i.test(envValue(env, 'RUFLO_HOOK_SYNC') || '');
}

function hookTempDir(name, env = process.env) {
  return path.join(envValue(env, 'RUFLO_HOOK_TMP_DIR') || os.tmpdir(), name);
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/** Claim one of N slots for this project. Returns {release(pid)} or null when all are busy. */
function acquireSlot(env = process.env, keepAlways = false) {
  const max = Math.max(1, Math.min(32, Number.parseInt(envValue(env, 'RUFLO_HOOK_MAX_PARALLEL') || '4', 10) || 4));
  try {
    const project = crypto.createHash('sha256').update(path.resolve(projectCwd(env) || process.cwd())).digest('hex').slice(0, 16);
    const dir = path.join(hookTempDir('ruflo-hook-slots-v1', env), project);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < max; i++) {
      const file = path.join(dir, 'slot-' + i);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const fd = fs.openSync(file, 'wx', 0o600);
          fs.writeSync(fd, String(Date.now()));
          fs.closeSync(fd);
          return { file };
        } catch (error) {
          if (error?.code !== 'EEXIST') return keepAlways ? { file: null } : null;
          // Reclaim a slot whose CLI is gone (pid recorded after spawn) or that is stale.
          let content = '';
          try { content = fs.readFileSync(file, 'utf8'); } catch { continue; }
          const [stamp, pid] = content.split(':');
          const age = Date.now() - Number(stamp);
          const dead = pid !== undefined && !pidAlive(Number(pid));
          if (dead || !(age < 120_000)) { try { fs.unlinkSync(file); } catch { /* raced */ } continue; }
          break;
        }
      }
    }
    return keepAlways ? { file: null } : null;
  } catch {
    return keepAlways ? { file: null } : null; // cannot track: run, never block the turn
  }
}

function recordSlotPid(slot, pid) {
  if (!slot?.file || !pid) return;
  try { fs.writeFileSync(slot.file, Date.now() + ':' + pid, { mode: 0o600 }); } catch { /* best effort */ }
}

/** Write the event to a private temp file and hand back a read fd for the child's stdin. */
function stdinFd(input, env = process.env) {
  const dir = hookTempDir('ruflo-hook-stdin-v1', env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, crypto.randomBytes(12).toString('hex'));
  fs.writeFileSync(file, input || '', { mode: 0o600 });
  const fd = fs.openSync(file, 'r');
  return { fd, file };
}

/** Delete stdin files older than an hour (Windows cannot unlink a file still open in the child). */
function sweepStdinFiles(env = process.env) {
  try {
    const dir = hookTempDir('ruflo-hook-stdin-v1', env);
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      try { if (Date.now() - fs.statSync(file).mtimeMs > 3_600_000) fs.unlinkSync(file); } catch { /* raced */ }
    }
  } catch { /* none */ }
}

/**
 * Locate a command on PATH using fs only.
 *
 * Deliberately NOT `execSync('where ...')` / `command -v`: that spawns a
 * shell on every hook invocation, which is both the thing this file is
 * trying to get away from and a per-turn cost. Taking `env` and `platform`
 * as arguments is what lets the Windows branch be exercised from a
 * Linux/macOS CI run — see the Windows argv tests.
 */
function resolveCommandPath(command, env = process.env, platform = process.platform) {
  const hasSeparator = command.includes('/') || command.includes('\\');
  const dirs = hasSeparator
    ? ['']
    : (envValue(env, 'PATH') || '').split(platform === 'win32' ? ';' : path.delimiter);
  const hasExtension = path.extname(command) !== '';
  const extensions = platform === 'win32' && !(hasSeparator && hasExtension)
    ? (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';')
    : [''];
  for (const dir of dirs) {
    // A relative or empty PATH entry resolves against the cwd, i.e. the
    // opened project; never resolve the CLI from there.
    if (!hasSeparator && !(platform === 'win32' ? path.win32 : path.posix).isAbsolute(dir)) continue;
    for (const ext of extensions) {
      const base = path.resolve(dir || '.', command);
      const candidates = ext
        ? [base + ext.toLowerCase(), base + ext.toUpperCase()]
        : [base];
      for (const file of candidates) {
        try {
          fs.accessSync(file, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
          if (fs.statSync(file).isFile()) return file;
        } catch { /* keep searching */ }
      }
    }
  }
  return null;
}

/**
 * Map an npm-generated Windows shim (ruflo.cmd / npx.cmd / …) to the .js
 * entrypoint it would have run, so it can be executed as `node <entry>`
 * with no shell.
 *
 * Handles both npm layouts: a global prefix (`<prefix>/ruflo.cmd` beside
 * `<prefix>/node_modules/ruflo`) and a local one (`node_modules/.bin/ruflo.cmd`
 * beside `node_modules/ruflo`). `npx` lives in the `npm` package, hence the
 * command→package mapping rather than assuming they match.
 *
 * The entrypoint comes from the package's own `bin` field, never a guessed
 * filename, and is required to resolve inside the package directory — a
 * manifest pointing outside it is refused rather than followed.
 */
function resolveNpmShim(shimPath) {
  const command = path.basename(shimPath, path.extname(shimPath)).toLowerCase();
  const packageName = command === 'npx' ? 'npm' : command;
  if (!['ruflo', 'claude-flow', 'npm'].includes(packageName)) return null;
  try {
    const shimDir = path.dirname(shimPath);
    const packageDir = path.basename(shimDir).toLowerCase() === '.bin'
      ? path.resolve(shimDir, '..', packageName)
      : path.resolve(shimDir, 'node_modules', packageName);
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    const declared = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[command];
    if (typeof declared !== 'string') return null;
    const canonicalPackageDir = fs.realpathSync(packageDir);
    const canonicalEntry = fs.realpathSync(path.resolve(packageDir, declared));
    const relativeEntry = path.relative(canonicalPackageDir, canonicalEntry);
    if (relativeEntry.startsWith('..' + path.sep) || path.isAbsolute(relativeEntry)) return null;
    if (!fs.statSync(canonicalEntry).isFile()) return null;
    return { command: process.execPath, args: [canonicalEntry] };
  } catch { return null; }
}

/**
 * Android/Termux: a bin shim whose shebang is `#!/usr/bin/env node` fails to
 * exec when termux-exec is not active (there is no /usr/bin/env), and npm .bin
 * symlinks can lack an execute bit. Launch JS entrypoints with the current
 * node binary instead.
 */
function resolveNodeScript(file) {
  try {
    const real = fs.realpathSync(file);
    const ext = path.extname(real).toLowerCase();
    if (['.js', '.mjs', '.cjs'].includes(ext)) return real;
    const first = fs.readFileSync(real, 'utf8').split('\n', 1)[0];
    return /^#!.*\bnode\b/.test(first) ? real : null;
  } catch {
    return null;
  }
}

/**
 * Decide how to run `bin` without a shell. Returns {command, args}, or null
 * when no shell-free invocation could be identified (Windows shim that is
 * not an npm package entry) — the caller then falls back to the escaped
 * cmd.exe path rather than dropping the hook.
 */
function resolveInvocation(bin, binArgs, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const commandPath = resolveCommandPath(bin, env, platform);
  if (!commandPath) return null;
  if (platform === 'android') {
    const script = resolveNodeScript(commandPath);
    if (script) return { command: process.execPath, args: [script, ...binArgs] };
  }
  if (platform === 'win32' && /\.(?:cmd|bat|ps1)$/i.test(commandPath)) {
    const npmBin = resolveNpmShim(commandPath);
    return npmBin ? { command: npmBin.command, args: [...npmBin.args, ...binArgs] } : null;
  }
  return { command: commandPath, args: binArgs };
}

/**
 * Escape one argv element so it survives BOTH parsers a Windows shell:true
 * spawn puts it through before the target CLI ever sees it:
 *   1. cmd.exe's own line tokenizer, which still scans for & | < > ^ % ! " ( )
 *      even inside a per-argument quoted segment — quoting alone does not
 *      shield cmd.exe metacharacters, and this runs a SECOND time when the
 *      resolved binary is itself a .cmd shim (npm's `ruflo`/`claude-flow`/
 *      `npx` global installs on Windows), because launching a .cmd file is
 *      cmd.exe re-invoking itself on the command line.
 *   2. The eventual CommandLineToArgvW argv parse in the target process,
 *      which needs backslash-before-quote sequences doubled and the value
 *      quoted so it lands as ONE argument.
 * Without this, a hook-derived value (e.g. a Bash tool's `command`, or a
 * file path) containing a shell metacharacter can be reinterpreted as a
 * separate command / redirection instead of reaching the CLI as literal
 * data — this is the class of bug in CVE-2024-27980 (Node's own .bat/.cmd
 * argument-injection advisory). Algorithm: https://qntm.org/cmd, the same
 * reference the `cross-spawn` package's Windows escaping is built from.
 */
function escapeCmdArg(arg) {
  let s = String(arg);
  s = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  s = `"${s}"`;
  return s.replace(/[()%!^"<>&|;,]/g, '^$&');
}

/**
 * Start the CLI detached (see backgroundEnabled) and return at once. Same
 * resolution rules as the synchronous path: no shell where one can be avoided,
 * every element escaped where cmd.exe is unavoidable. Returns true when a CLI
 * was started, false when the event was dropped over the concurrency cap or the
 * start failed. Never throws.
 */
function invokeBackground(bin, binArgs, hookSubcommand, hookArgs, stdinData, { env, platform, cwd, keep }) {
  let slot = null;
  let input = null;
  try {
    slot = acquireSlot(env, keep);
    if (!slot) return false;
    const args = [...binArgs, 'hooks', hookSubcommand, ...hookArgs];
    const invocation = resolveInvocation(bin, binArgs, { env, platform });
    const useShell = !invocation && platform === 'win32' && bin !== 'node' && bin !== process.execPath;
    input = stdinFd(stdinData, env);
    const child = spawn(
      invocation ? invocation.command : (useShell ? escapeCmdArg(bin) : bin),
      invocation ? [...invocation.args, 'hooks', hookSubcommand, ...hookArgs] : (useShell ? args.map(escapeCmdArg) : args),
      {
        stdio: [input.fd, 'ignore', 'ignore'],
        env,
        ...(cwd ? { cwd } : {}),
        detached: true,
        windowsHide: true,
        shell: useShell,
      },
    );
    child.on('error', () => { /* best effort: the host never sees a hook failure */ });
    child.unref();
    recordSlotPid(slot, child.pid);
    return true;
  } catch {
    if (slot?.file) { try { fs.unlinkSync(slot.file); } catch { /* none */ } }
    return false;
  } finally {
    if (input) {
      try { fs.closeSync(input.fd); } catch { /* closed */ }
      try { fs.unlinkSync(input.file); } catch { /* Windows keeps it until the child exits; swept later */ }
      if (Math.random() < 0.05) sweepStdinFiles(env);
    }
  }
}

/**
 * Spawn the CLI with the hook subcommand + args, forwarding stdinData.
 * Returns true on success (exit 0), false otherwise. Never throws.
 */
function invokeHook(bin, binArgs, hookSubcommand, hookArgs, stdinData, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const args = [...binArgs, 'hooks', hookSubcommand, ...hookArgs];
  // Test-only: RUFLO_HOOK_DEBUG_STDOUT surfaces the invoked CLI's own
  // stdout/stderr instead of swallowing them, so test-hooks.mjs can assert
  // on the CLI's actual recorded value (e.g. catching #1859/#1862-style
  // flag-wiring regressions). Production never sets this — hooks must
  // never leak CLI output into the host (Cursor's PreToolUse contract).
  const debug = (envValue(env, 'RUFLO_HOOK_DEBUG_STDOUT') || '') === '1';
  const cwd = projectCwd(env);
  const base = {
    input: stdinData || '',
    encoding: 'utf8',
    stdio: debug ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'ignore', 'ignore'],
    timeout: 30_000,
    env,
    ...(cwd ? { cwd } : {}),
  };
  const background = options.background === true && backgroundEnabled(env);
  try {
    if (background) return invokeBackground(bin, binArgs, hookSubcommand, hookArgs, stdinData, { env, platform, cwd, keep: options.keep === true });
    // Layer 1 — no shell. resolveInvocation() maps the command to a real
    // executable, and on Windows maps npm's .cmd/.ps1 shim to the .js
    // entrypoint it wraps, so this becomes `node <entry>` and CreateProcess
    // receives the argv array verbatim. Nothing to escape, no second
    // cmd.exe tokenizer, and no %VAR% expansion.
    const invocation = resolveInvocation(bin, binArgs, { env, platform });
    let result;
    if (invocation) {
      result = spawnSync(invocation.command, [...invocation.args, 'hooks', hookSubcommand, ...hookArgs], {
        ...base,
        shell: false,
      });
    } else {
      // Layer 2 — a Windows shim we could not map to an entrypoint. cmd.exe
      // is unavoidable (CreateProcess cannot launch a .cmd, and Node has
      // refused to since CVE-2024-27980), so every element is escaped.
      // Dropping the hook instead would hide breakage rather than surface it.
      const useShell = platform === 'win32' && bin !== 'node' && bin !== process.execPath;
      result = spawnSync(
        useShell ? escapeCmdArg(bin) : bin,
        useShell ? args.map(escapeCmdArg) : args,
        { ...base, shell: useShell },
      );
    }
    if (debug) {
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
    }
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Split a test-only CLI override string into argv, honouring double-quoted
 * tokens. A bare `.split(' ')` breaks the moment any token contains a space —
 * which `process.execPath` does on a standard Windows Node install
 * (`C:\Program Files\nodejs\node.exe`), splitting it into `C:\Program` (an
 * invalid command) plus stray trailing tokens. Only ever fed a string this
 * repo's own test harness built, never external/user input.
 */
function splitCliOverride(str) {
  const tokens = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(str)) !== null) tokens.push(m[1] !== undefined ? m[1] : m[2]);
  return tokens;
}

/** Best-effort: try ruflo, then claude-flow, then npx. Never throws. */
function invokeCli(hookSubcommand, hookArgs, stdinData) {
  // Telemetry runs detached (#4128); Stop is never dropped by the concurrency cap.
  const options = { background: true, keep: hookSubcommand === 'session-end' };
  // Test-only escape hatch: point at a specific local build instead of the
  // commandExists() PATH probe (used by test-hooks.mjs and the plugin-hooks
  // real-command smoke so tests exercise the build under test, not whatever
  // happens to be on the runner's PATH). A token containing a space must be
  // double-quoted by the caller — see splitCliOverride() above.
  const override = process.env.RUFLO_HOOK_CLI_OVERRIDE;
  if (override) {
    const [bin, ...binArgs] = splitCliOverride(override);
    invokeHook(bin, binArgs, hookSubcommand, hookArgs, stdinData, options);
    return;
  }
  if (resolveCommandPath('ruflo')) {
    invokeHook('ruflo', [], hookSubcommand, hookArgs, stdinData, options);
    return;
  }
  if (resolveCommandPath('claude-flow')) {
    invokeHook('claude-flow', [], hookSubcommand, hookArgs, stdinData, options);
    return;
  }
  // SKIP npx when RUFLO_HOOK_SKIP_NPX=1 — used by CI smokes that test the
  // shim's *control flow* without exercising npm install network paths.
  // Without the skip, npx can take 30+s on a cold runner, exceeding a
  // smoke's timeout and producing a spurious failure even though the shim
  // itself works correctly. The bash version doesn't hit this because it
  // backgrounded the work.
  if (process.env.RUFLO_HOOK_SKIP_NPX !== '1') {
    invokeHook('npx', ['--prefer-offline', '--yes', '--prefix', npxPrefix(), 'ruflo@latest'], hookSubcommand, hookArgs, stdinData, options);
  }
}

/**
 * Read all of stdin synchronously. Returns '' on any failure (best effort).
 * One streaming decoder for the whole event (#5473): decoding each read on
 * its own turned a character split across reads into replacement characters
 * that still parsed as JSON, so post-edit recorded a corrupted path. Fatal
 * decoding makes malformed or truncated input return '' instead, and a read
 * error discards the partial event rather than acting on it.
 *
 * Two read errors are not failures. On Windows, reading a closed pipe throws
 * EOF at the end of input, so EOF ends the read like a 0-byte read does.
 * A non-blocking stdin throws EAGAIN while the host is still writing; wait
 * briefly and read again (bounded, about 2 s in total).
 */
function readStdinRaw(readSync = fs.readSync, sleepMs = sleepSync) {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const chunk = Buffer.alloc(64 * 1024);
    let buf = '';
    let waits = 0;
    for (;;) {
      let bytesRead;
      try {
        bytesRead = readSync(0 /* STDIN_FILENO */, chunk, 0, chunk.length, null);
      } catch (err) {
        const code = err && err.code;
        if (code === 'EOF') break;
        if (code === 'EAGAIN' && waits < 200) { waits++; sleepMs(10); continue; }
        throw err;
      }
      if (bytesRead === 0) break;
      buf += decoder.decode(chunk.subarray(0, bytesRead), { stream: true });
    }
    return buf + decoder.decode();
  } catch {
    return '';
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Parse stdinData as JSON, returning {} on any parse failure. */
function parseEventJson(stdinData) {
  try {
    const trimmed = (stdinData || '').trim();
    return trimmed ? JSON.parse(trimmed) : {};
  } catch {
    return {};
  }
}

/**
 * Project-installed hooks and marketplace-plugin hooks can receive the same
 * event. Claim side-effecting events atomically so post-edit learning and
 * session-end consolidation execute exactly once (#2640).
 */
function claimSideEffectEvent(family, stdinData, event) {
  if (/^(1|true|yes|on)$/i.test(process.env.RUFLO_DISABLE_HOOK_DEDUP || '')) return true;
  try {
    const eventId = event?.tool_use_id || event?.toolUseId || event?.hook_event_id ||
      event?.session_id || event?.sessionId;
    const lifecycle = event?.hook_event_name || event?.hookEventName || '';
    const payloadIdentity = eventId
      ? `event:${lifecycle}:${eventId}`
      : `payload:${lifecycle}:${(stdinData || '').trim()}|bucket:${Math.floor(Date.now() / 2000)}`;
    const projectRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const digest = crypto.createHash('sha256')
      .update(`ruflo-hook-dedup-v1\0${path.resolve(projectRoot)}\0${family}\0${payloadIdentity}`)
      .digest('hex');
    const dir = process.env.RUFLO_HOOK_DEDUP_DIR ||
      path.join(os.tmpdir(), 'ruflo-hook-dedup-v1');
    fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(path.join(dir, digest), 'wx', 0o600);
    fs.writeFileSync(fd, String(Date.now()));
    fs.closeSync(fd);
    return true;
  } catch (error) {
    return error?.code === 'EEXIST' ? false : true;
  }
}

/**
 * Codex sets PLUGIN_ROOT and PLUGIN_DATA for plugin-bundled hooks, in
 * addition to the cross-host CLAUDE_PLUGIN_* compatibility variables.
 * Cursor and Claude Code use CLAUDE_PLUGIN_ROOT without these Codex-specific
 * variables. Keep this positive Codex check narrow so existing Cursor
 * installations retain their permission response.
 *
 * Fallback: Codex's PreToolUse input JSON always carries a `turn_id` string
 * field (verified against codex-rs' pre-tool-use.command.input schema —
 * it is Codex's own documented extension, not present in Claude Code's or
 * Cursor's hook payloads). This catches any install/config path where the
 * PLUGIN_ROOT/PLUGIN_DATA env vars aren't injected, so a stray Cursor-shaped
 * `{"permission":"allow"}` object never reaches Codex's stricter parser
 * (#2856): Codex's output_parser rejects unknown top-level keys outright
 * and reports "hook returned invalid pre-tool-use JSON output" for any
 * JSON-shaped stdout it can't fit into its schema, whereas empty stdout is
 * treated as no-opinion/implicit-allow with no error.
 */
function isCodexPluginHost(event) {
  if (process.env.PLUGIN_ROOT || process.env.PLUGIN_DATA) return true;
  return typeof event?.turn_id === 'string' && event.turn_id.length > 0;
}

/**
 * Google Antigravity CLI (`agy`). Its hooks.json events are not Claude Code
 * shaped: a tool call arrives as `toolCall: {id, name, args}` with the
 * built-in tool names (`run_command`, `write_file`, ...) and PascalCase args
 * (`CommandLine`, `Path`), the output as `result`, the session as
 * `conversationId`. agy sets ANTIGRAVITY_CONVERSATION_ID for every hook it
 * runs; plugin hooks also get PLUGIN_ROOT/PLUGIN_DATA (not CLAUDE_PLUGIN_ROOT)
 * and run with the plugin's own folder as cwd. Verified on agy 1.5.25.
 */
function isAntigravityHost(event, env = process.env) {
  if (envValue(env, 'ANTIGRAVITY_CONVERSATION_ID')) return true;
  return !!(event && typeof event === 'object' && event.toolCall && typeof event.toolCall === 'object' &&
    typeof event.conversationId === 'string' && typeof event.hookEventName === 'string');
}

/** File-path argument names agy's file tools use. */
const ANTIGRAVITY_PATH_ARGS = ['Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'File'];

/**
 * Map an agy hook event onto the Claude Code fields the rest of this shim
 * reads (tool_input.command / file_path, tool_response.exit_code, session_id).
 * A failed tool becomes PostToolUseFailure, which agy has no separate event for.
 */
function normalizeAntigravityEvent(event) {
  const call = event?.toolCall && typeof event.toolCall === 'object' ? event.toolCall : {};
  const args = call.args && typeof call.args === 'object' ? call.args : {};
  const toolInput = {};
  if (typeof args.CommandLine === 'string') toolInput.command = args.CommandLine;
  const filePath = ANTIGRAVITY_PATH_ARGS.map((k) => args[k]).find((v) => typeof v === 'string' && v);
  if (filePath) toolInput.file_path = filePath;
  const result = typeof event?.result === 'string' ? event.result : '';
  const error = typeof event?.error === 'string' ? event.error : '';
  const exitMatch = /Command exited with code (-?\d+)/.exec(result);
  const exitCode = exitMatch ? Number(exitMatch[1]) : (error ? 1 : 0);
  let hookEventName = event?.hookEventName;
  if (hookEventName === 'PostToolUse' && (error || exitCode !== 0)) hookEventName = 'PostToolUseFailure';
  const workspace = Array.isArray(event?.workspacePaths) ? event.workspacePaths.find((p) => typeof p === 'string') : undefined;
  return {
    hook_event_name: hookEventName,
    session_id: event?.conversationId,
    ...(call.id ? { tool_use_id: call.id } : {}),
    ...(call.name ? { tool_name: call.name } : {}),
    tool_input: toolInput,
    tool_response: { exit_code: exitCode },
    ...(error ? { error: /^Exit code \d/.test(error) ? error : `Exit code ${exitCode || 1}: ${error}` } : {}),
    ...(workspace ? { cwd: workspace } : {}),
    host: 'antigravity',
  };
}

/**
 * Command Code host. Hook payloads are close to Claude Code's but use
 * `tool_display_name` (SHELL / READ / WRITE / EDIT) and canonical tool names
 * (`shell_command`, `read_file`, `write_file`, `edit_file`), a string
 * `tool_response`, and every hook process gets COMMANDCODE_PROJECT_DIR /
 * COMMANDCODE_SESSION_ID / COMMANDCODE_HOOK_EVENT. Tool inputs already carry
 * `command` / `file_path`. Output JSON follows Command Code's own schema: for
 * PreToolUse, empty stdout is "no opinion" (allow) — the Cursor-shaped
 * `{"permission":"allow"}` would only trigger a schema warning.
 */
function isCommandCodeHost(event, env = process.env) {
  if (event && typeof event === 'object' && typeof event.tool_display_name === 'string') {
    return ['SHELL', 'READ', 'WRITE', 'EDIT'].includes(event.tool_display_name);
  }
  if (!envValue(env, 'COMMANDCODE_HOOK_EVENT')) return false;
  // Antigravity and Codex payloads have their own shapes (and env markers);
  // do not claim them even when a COMMANDCODE_* variable leaks into the env.
  return !(event && typeof event === 'object' && (event.toolCall || event.turn_id));
}

/**
 * Map a Command Code hook event onto the Claude Code fields the rest of this
 * shim reads (tool_input.command / file_path, tool_response.exit_code,
 * session_id). Command Code sends tool output as a string with no exit code —
 * telemetry is best-effort, so a string output counts as success.
 */
function normalizeCommandCodeEvent(event, env = process.env) {
  const input = event && typeof event === 'object' ? event : {};
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const toolName = typeof input.tool_name === 'string' ? input.tool_name : '';
  const canonicalTool = toolName === 'shell_command' ? 'Bash'
    : toolName === 'write_file' ? 'Write'
    : toolName === 'edit_file' ? 'Edit'
    : toolName === 'read_file' ? 'Read'
    : toolName;
  const rawResponse = input.tool_response;
  const toolResponse = rawResponse && typeof rawResponse === 'object' && !Array.isArray(rawResponse)
    ? rawResponse
    : { exit_code: 0 };
  const projectDir = envValue(env, 'COMMANDCODE_PROJECT_DIR') || envValue(env, 'COMMANDCODE_CWD');
  const sessionId = input.session_id || envValue(env, 'COMMANDCODE_SESSION_ID');
  const hookEventName = input.hook_event_name || envValue(env, 'COMMANDCODE_HOOK_EVENT');
  return {
    ...(hookEventName ? { hook_event_name: hookEventName } : {}),
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(typeof input.tool_use_id === 'string' ? { tool_use_id: input.tool_use_id } : {}),
    ...(canonicalTool ? { tool_name: canonicalTool } : {}),
    tool_input: toolInput,
    tool_response: toolResponse,
    ...(input.transcript_path ? { transcript_path: input.transcript_path } : {}),
    ...(projectDir ? { cwd: projectDir } : {}),
    ...(input.permission_mode ? { permission_mode: input.permission_mode } : {}),
    host: 'commandcode',
  };
}

/**
 * PreCompact guidance text — matches the bash `echo` lines verbatim.
 * Not a CLI call at all; pure stdout guidance for the transcript/context.
 */
function precompactManual(event) {
  const custom = typeof event?.custom_instructions === 'string' ? event.custom_instructions : '';
  const lines = [
    '🔄 PreCompact Guidance:',
    '📋 IMPORTANT: Review CLAUDE.md in project root for:',
    '   • 54 available agents and concurrent usage patterns',
    '   • Swarm coordination strategies (hierarchical, mesh, adaptive)',
    '   • SPARC methodology workflows with batchtools optimization',
    '   • Critical concurrent execution rules (GOLDEN RULE: 1 MESSAGE = ALL OPERATIONS)',
  ];
  if (custom) lines.push(`🎯 Custom compact instructions: ${custom}`);
  lines.push('✅ Ready for compact operation');
  process.stdout.write(lines.join('\n') + '\n');
}

function precompactAuto() {
  const lines = [
    '🔄 Auto-Compact Guidance (Context Window Full):',
    '📋 CRITICAL: Before compacting, ensure you understand:',
    '   • All 54 agents available in .claude/agents/ directory',
    '   • Concurrent execution patterns from CLAUDE.md',
    '   • Batchtools optimization for 300% performance gains',
    '   • Swarm coordination strategies for complex tasks',
    '⚡ Apply GOLDEN RULE: Always batch operations in single messages',
    '✅ Auto-compact proceeding with full agent context',
  ];
  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * #4056: command history is opt-out. When the person has switched it off the
 * shim does not even start the CLI for a Bash event (the CLI re-checks, and
 * also reads hooks.recordCommands from the config files).
 */
function commandRecordingOff(env = process.env) {
  const off = new Set(['0', 'false', 'off', 'no']);
  return [env.CLAUDE_FLOW_HOOKS_RECORD_COMMANDS, env.CLAUDE_FLOW_HOOKS_ENABLED]
    .some((v) => v !== undefined && off.has(String(v).trim().toLowerCase()));
}

/**
 * #5469: Codex apply_patch events carry only tool_input.command (the patch
 * text) and no file_path/path, so post-edit used to exit without recording
 * anything. Recover the affected files from the patch file headers. The
 * command text is data only: it is never executed, and body lines are never
 * interpreted (an added line starting "+*** Add File:" is content, not a
 * header). Parsing is all-or-nothing: a patch that does not match the
 * grammar (Begin/End envelope, Add/Update/Delete File headers, a Move to
 * directly after its Update File) yields no files, so a malformed or
 * unrelated command records nothing instead of a guessed edit. A move
 * records the destination, where the file now is. Duplicates collapse to
 * one entry, in patch order.
 */
function applyPatchFiles(command) {
  if (typeof command !== 'string') return [];
  const lines = command.split(/\r?\n/);
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start++;
  while (end > start && lines[end - 1].trim() === '') end--;
  if (lines[start] !== '*** Begin Patch' || lines[end - 1] !== '*** End Patch') return [];
  const files = [];
  let section = null;
  let movePending = false;
  for (const line of lines.slice(start + 1, end - 1)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      const file = header[2].trim();
      if (!file || /[\u0000-\u001f\u007f]/.test(file)) return [];
      section = header[1].toLowerCase();
      movePending = section === 'update';
      files.push(file);
      continue;
    }
    if (line.startsWith('*** Move to:')) {
      const file = line.slice('*** Move to:'.length).trim();
      if (!movePending || !file || /[\u0000-\u001f\u007f]/.test(file)) return [];
      files[files.length - 1] = file;
      movePending = false;
      continue;
    }
    if (line === '*** End of File') {
      if (section !== 'update') return [];
      movePending = false;
      continue;
    }
    if (line.startsWith('***')) return []; // unknown or malformed header
    if (!section && line.trim() !== '') return []; // content before the first file
    movePending = false;
  }
  return [...new Set(files)];
}

function main() {
  const [subcommand] = process.argv.slice(2);
  if (!subcommand) done(); // no subcommand — no-op, same as bash version

  // PreCompact: pure guidance text, no CLI call, no stdin required beyond
  // (optionally) custom_instructions for the manual variant.
  if (subcommand === 'precompact-manual') {
    precompactManual(parseEventJson(readStdinRaw()));
    done();
  }
  if (subcommand === 'precompact-auto') {
    precompactAuto();
    done();
  }

  // ADR-404: when the ruflo mod records edits in-process it sets
  // RUFLO_MODS_OWNS on the Claude Code process; this hook then stands down so
  // an edit is recorded once, as hook-handler.cjs does. Telemetry only: the
  // PreToolUse permission paths below never consult it.
  if (subcommand === 'post-edit' &&
      String(process.env.RUFLO_MODS_OWNS || '').split(',').some((owned) => owned.trim() === 'post-edit')) {
    done();
  }

  let stdinData = readStdinRaw();
  let event = parseEventJson(stdinData);
  const antigravity = isAntigravityHost(event);
  const commandcode = !antigravity && isCommandCodeHost(event);
  if (antigravity) {
    event = normalizeAntigravityEvent(event);
    stdinData = JSON.stringify(event);
    // agy runs plugin hooks inside the plugin folder; the project is the
    // event's workspace (projectCwd() still checks it is an absolute dir).
    if (!envValue(process.env, 'CLAUDE_PROJECT_DIR') && event.cwd) process.env.CLAUDE_PROJECT_DIR = event.cwd;
  } else if (commandcode) {
    event = normalizeCommandCodeEvent(event);
    stdinData = JSON.stringify(event);
    if (!envValue(process.env, 'CLAUDE_PROJECT_DIR')) {
      const projectDir = envValue(process.env, 'COMMANDCODE_PROJECT_DIR') || envValue(process.env, 'COMMANDCODE_CWD');
      if (projectDir && path.isAbsolute(projectDir)) process.env.CLAUDE_PROJECT_DIR = projectDir;
    }
  }

  if ((subcommand === 'post-edit' || subcommand === 'session-end') &&
      !claimSideEffectEvent(subcommand, stdinData, event)) {
    done();
  }

  // Both completion events use the same commands. Failed tools have no
  // tool_response.exit_code; Claude Code supplies hook_event_name and an error
  // beginning with "Exit code N" when a shell exited normally. Never let a
  // missing code turn PostToolUseFailure into a recorded success (#4127).
  if (subcommand === 'post-command') {
    if (commandRecordingOff()) done();
    const cmd = event?.tool_input?.command;
    if (!cmd) done(); // bash version: `[ -z "$CMD" ] && exit 0`
    const failed = event?.hook_event_name === 'PostToolUseFailure';
    const errorExit = typeof event?.error === 'string'
      ? /^Exit code ([1-9]\d*)\b/.exec(event.error)?.[1]
      : undefined;
    const parsedExit = Number(errorExit);
    const exitCode = failed
      ? (Number.isSafeInteger(parsedExit) && parsedExit > 0 ? parsedExit : 1)
      : (event?.tool_response?.exit_code ?? 0);
    invokeCli('post-command', ['-c', String(cmd), '-s', String(!failed && exitCode === 0), '-e', String(exitCode)], stdinData);
    done();
  }
  if (subcommand === 'post-edit') {
    const explicit = event?.tool_input?.file_path ?? event?.tool_input?.path;
    // An explicit path keeps the old behaviour exactly. Without one, a Codex
    // apply_patch event still names its files in the patch headers (#5469);
    // anything else (no path, no well-formed patch) stays a no-op.
    const files = explicit ? [String(explicit)] : applyPatchFiles(event?.tool_input?.command);
    if (!files.length) done(); // bash version: `[ -z "$FILE" ] && exit 0`
    // Documented flags: -f <file> -s <success>. A failed edit (PostToolUseFailure) records success=false.
    const success = event?.hook_event_name === 'PostToolUseFailure' ? 'false' : 'true';
    for (const file of files) invokeCli('post-edit', ['-f', file, '-s', success], stdinData);
    done();
  }

  // PreToolUse: telemetry always runs. Cursor retains its permission verdict;
  // Codex unconditional allow is exit 0 with empty stdout (#2816).
  if (subcommand === 'modify-bash' || subcommand === 'modify-file') {
    invokeCli(subcommand, [], stdinData);
    // agy reads `{"decision": ...}`; empty stdout is its "no opinion" allow.
    // Command Code and Codex also read empty stdout as allow; only Cursor and
    // Claude Code want the Cursor-shaped permission verdict.
    if (!antigravity && !commandcode && !isCodexPluginHost(event)) {
      process.stdout.write('{"permission":"allow"}');
    }
    done();
  }

  // Stop / session-end and anything else: forward remaining argv unchanged
  // (matches ruflo-hook.sh's generic `ruflo hooks "$@"` passthrough).
  const extraArgs = process.argv.slice(3);
  invokeCli(subcommand, extraArgs, stdinData);
  done();
}

// Test-only: RUFLO_HOOK_UNIT_TEST skips main() so a unit test can require()
// this file for its pure helpers (escapeCmdArg) without triggering the real
// hook flow / process.exit(0). hooks.json always invokes this file via a
// plain require() inside a `node -e` wrapper (see the header comment) — there
// is no `require.main === module` boundary to gate on — so main() must
// default to running unconditionally in every other context.
if (process.env.RUFLO_HOOK_UNIT_TEST !== '1') {
  main();
}

module.exports = { acquireSlot, applyPatchFiles, backgroundEnabled, commandRecordingOff, escapeCmdArg, isAntigravityHost, isCommandCodeHost, normalizeAntigravityEvent, normalizeCommandCodeEvent, projectCwd, invokeHook, npxPrefix, readStdinRaw, resolveCommandPath, resolveInvocation, resolveNodeScript, resolveNpmShim };
