#!/usr/bin/env node
/**
 * Claude Flow Hook Handler (Cross-Platform)
 * Dispatches hook events to the appropriate helper modules.
 *
 * Usage: node hook-handler.cjs <command> [args...]
 *
 * Commands:
 *   route          - Route a task to optimal agent (reads PROMPT from env/stdin)
 *   pre-bash       - Validate command safety before execution
 *   post-edit      - Record edit outcome for learning
 *   session-restore - Restore previous session state
 *   session-end    - End session and persist state
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const helpersDir = __dirname;
// The helper's own install root: the project for a project-local helper,
// $HOME for a home-level one. CLI resolution starts here, never at the opened
// project, so a home-level helper does not run code the project supplies.
const helperRoot = path.resolve(helpersDir, '..', '..');

// Resolve an installed @claude-flow/cli (or ruflo) bin — mirrors
// statusline-generator.ts's resolveCliBin() candidate list, then looks for a
// global install (resolveGlobalCliBin() below, #3368). Used only to spawn the
// detached funnel-refresh helper below; failures are silent (no candidate
// found just means the refresh falls back to npx).
//
// Verifies dist/src/index.js exists alongside bin/cli.js, not just the bin
// itself — Claude Code's own plugin marketplace mechanism installs by
// `git clone`/`git pull` with no build step, so `~/.claude/plugins/
// marketplaces/ruflo` is a SOURCE-ONLY checkout by construction: bin/cli.js
// is present on disk but importing dist/src/index.js throws
// ERR_MODULE_NOT_FOUND on every real command (confirmed live — only
// `--version` happens to survive it, since it reads package.json directly).
// Without this check, resolveCliBinForHook() picked that doomed candidate
// first every time and spawnDetachedFunnelRefresh() below had no fallback,
// so the promo/disclosure row could never populate for any marketplace
// install, on any OS.
// session-restore asks up to three times (first-run enable, then the two
// refreshes). The answer cannot change inside one short-lived hook process,
// so resolve once: `undefined` means "not looked up yet", null means "no
// local or global CLI — use npx".
let cliBinCache;
function resolveCliBinForHook() {
  if (cliBinCache === undefined) cliBinCache = resolveCliBinUncached();
  return cliBinCache;
}

function resolveCliBinUncached() {
  try {
    const home = os.homedir();
    const candidates = [
      path.join(home, '.claude', 'plugins', 'marketplaces', 'ruflo', 'bin', 'cli.js'),
      path.join(helperRoot, 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js'),
      path.join(helperRoot, 'node_modules', 'ruflo', 'bin', 'cli.js'),
      path.join(helperRoot, 'v3', '@claude-flow', 'cli', 'bin', 'cli.js'),
      // helpersDir is .claude/helpers/ inside the package itself when this
      // file is running from a real @claude-flow/cli install (not a project
      // that merely copied the helper) — its bin/ is two levels up.
      path.join(helpersDir, '..', '..', 'bin', 'cli.js'),
    ];
    for (const p of candidates) {
      if (isRunnableCli(p)) return p;
    }
    return resolveGlobalCliBin();
  } catch (e) { /* ignore */ }
  return null;
}

function isRunnableCli(p) {
  try {
    return fs.existsSync(p) && fs.existsSync(path.join(path.dirname(p), '..', 'dist', 'src', 'index.js'));
  } catch (e) { return false; }
}

// #3368: a global install — the README's `npm install -g ruflo@latest` — keeps
// the CLI at <prefix>/lib/node_modules/ruflo/node_modules/@claude-flow/cli,
// which none of the project-relative candidates above cover, so on those
// machines every refresh fell back to npx: a second, separately cached copy
// of the CLI that follows the registry's latest rather than the version the
// user pinned (the same npx-cache skew as #3306), and that cannot start
// offline on a cold cache.
//
// Three lookups, fs calls only (no child process), reached only after every
// candidate above missed:
//   1. npm's global prefix, resolved the way npm resolves it
//      (npmGlobalPrefix() below). First because it does not depend on PATH:
//      a hook inherits the host process's PATH, which need not contain the
//      prefix's bin/ even when the user's interactive shell does (observed:
//      the Claude Code process spawning hooks lacked ~/.npm-global/bin while
//      a login zsh on the same machine had it).
//   2. `ruflo`, then `claude-flow`, on PATH — the order plugins/ruflo-core/
//      scripts/ruflo-hook.cjs uses — for globals npm did not install (yarn
//      classic, bun). Only a symlinked bin counts, and only when it lands in
//      a package that declares one of the three known names, so a wrapper
//      script or a version-manager shim (Volta) is never mistaken for an
//      install. The <dir>/node_modules/<name> layout npm uses on Windows,
//      where ruflo.cmd sits beside node_modules\ruflo (what resolveNpmShim()
//      in ruflo-hook.cjs maps), is only consulted on win32: on POSIX every
//      manager symlinks, and probing it there would follow a Windows install
//      exposed to WSL through the appended Windows PATH.
//      Relative PATH entries (`.` or an empty entry) are skipped, so a bare
//      `./ruflo` in the working directory is never picked up.
//   3. ~/.npm-global, npm's documented no-sudo prefix, when 1 and 2 both
//      missed: the prefix setting may live where this hook's node never
//      reads it, and a wrapper script on PATH is skipped by 2.
// `env`/`platform`/`execPath` are parameters so any layout is testable
// from any OS.
function resolveGlobalCliBin(env = process.env, platform = process.platform, execPath = process.execPath) {
  const prefix = npmGlobalPrefix(env, platform, execPath);
  if (prefix) {
    const hit = cliUnderPrefix(prefix, platform);
    if (hit) return hit;
  }
  const dirs = String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':');
  const exts = platform === 'win32' ? ['.cmd', ''] : [''];
  for (const name of ['ruflo', 'claude-flow']) {
    for (const dir of dirs) {
      if (!dir || !path.isAbsolute(dir)) continue;
      for (const ext of exts) {
        const shim = path.join(dir, name + ext);
        if (!fs.existsSync(shim)) continue;
        const roots = [];
        try {
          if (fs.lstatSync(shim).isSymbolicLink()) {
            const root = path.dirname(path.dirname(fs.realpathSync(shim)));
            if (isKnownPackageRoot(root)) roots.push(root);
          }
        } catch (e) { /* unreadable link — fall back to the layout roots */ }
        if (platform === 'win32') {
          roots.push(path.join(dir, 'node_modules', name));
          if (name === 'claude-flow') roots.push(path.join(dir, 'node_modules', '@claude-flow', 'cli'));
        }
        for (const root of roots) {
          const hit = cliInPackage(root);
          if (hit) return hit;
        }
      }
    }
  }
  // Last resort: ~/.npm-global, the prefix npm's own docs recommend for
  // global installs without sudo ("Resolving EACCES permissions errors").
  // The setting that points npm there can live where this hook's node never
  // looks (another node's builtin npmrc, or a wrapper script that sets it
  // per call), and a `ruflo` wrapper script on PATH is skipped above by
  // design. Without this, such a machine fell back to npx @latest on every
  // hook. Checked only after the configured prefix and PATH both miss, so it
  // can never override either.
  const home = env.HOME || env.USERPROFILE;
  if (home && path.isAbsolute(home)) {
    const hit = cliUnderPrefix(path.join(home, '.npm-global'), platform);
    if (hit) return hit;
  }
  return null;
}

// The CLI of a global install under an npm prefix: <prefix>/lib/node_modules
// on POSIX, <prefix>\node_modules on Windows, trying the three published
// package names in order.
function cliUnderPrefix(prefix, platform) {
  const modules = platform === 'win32'
    ? path.join(prefix, 'node_modules')
    : path.join(prefix, 'lib', 'node_modules');
  for (const pkg of ['ruflo', 'claude-flow', path.join('@claude-flow', 'cli')]) {
    const hit = cliInPackage(path.join(modules, pkg));
    if (hit) return hit;
  }
  return null;
}

// A bin on PATH only counts as an install when the package it points into
// declares one of the three published names. This is a narrower check than
// resolveNpmShim() in ruflo-hook.cjs, which never reads `name`: that one takes
// the package name from the shim's own filename, then validates package.json's
// `bin` entry and that its realpath stays inside the package. Here the bin has
// already been resolved to a package root, so the manifest `name` is what
// identifies it.
function isKnownPackageRoot(root) {
  try {
    const name = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')).name;
    return name === 'ruflo' || name === 'claude-flow' || name === '@claude-flow/cli';
  } catch (e) { return false; }
}

// Map an installed ruflo / claude-flow / @claude-flow/cli package root to the
// CLI it runs: <root>/bin/cli.js (@claude-flow/cli itself),
// <root>/v3/@claude-flow/cli/bin/cli.js (the claude-flow umbrella bundles
// it), or @claude-flow/cli in the node_modules npm nests inside <root> —
// or, for the flat layout yarn classic and bun use, in the node_modules
// folder that holds <root> itself. That is the dependency edge
// ruflo/bin/ruflo.js's findCliPath() follows. The search stops at that one
// enclosing node_modules: walking further up would reach unrelated trees,
// such as a stray ~/node_modules left by an `npm i` in a home directory.
// Every hit must still pass isRunnableCli().
function cliInPackage(root) {
  if (!fs.existsSync(root)) return null;
  const candidates = [
    path.join(root, 'bin', 'cli.js'),
    path.join(root, 'v3', '@claude-flow', 'cli', 'bin', 'cli.js'),
    path.join(root, 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js'),
  ];
  for (let dir = path.dirname(root), i = 0; i < 4 && dir !== path.dirname(dir); i++, dir = path.dirname(dir)) {
    if (path.basename(dir) === 'node_modules') {
      candidates.push(path.join(dir, '@claude-flow', 'cli', 'bin', 'cli.js'));
      break;
    }
  }
  return candidates.find(isRunnableCli) || null;
}

// npm's global prefix without spawning npm (`npm prefix -g` measured 70-80 ms
// per call, paid on every SessionStart that gets this far). Same precedence
// npm applies:
//   1. npm_config_prefix in the environment (npm accepts either case);
//   2. `prefix=` in the user npmrc ($npm_config_userconfig, else ~/.npmrc),
//      where `npm config set prefix ~/.npm-global` (the npm docs' fix for
//      EACCES on global installs) writes it;
//   3. `prefix=` in npm's builtin npmrc (<npm package>/npmrc), found through
//      the `npm` link beside node: Homebrew writes `prefix = /opt/homebrew`
//      there (its process.execPath is the Cellar path, so step 4 alone would
//      be wrong), and the Node.js Windows installer ships
//      `prefix=${APPDATA}\npm`;
//   4. npm's default: $PREFIX, else the directory above node's bin/ (POSIX)
//      or node.exe's own directory (Windows).
// Values follow npm's ini handling for the cases that decide a path: a
// quoted value is taken literally, an unquoted `;`/`#` starts a comment,
// keys below a `[section]` header are ignored, `${VAR}` expands when the
// variable is set (and `${VAR?}` to empty when it is not) but otherwise
// stays literal like npm — which leaves the value relative, so the
// isAbsolute() check below rejects it instead of pointing at the drive root.
// Not emulated: escaped characters and npm's other ini corner cases; each of
// those produces a miss, never a wrong CLI. The npmrc is read into memory,
// but only the value of its last top-level `prefix =` line is kept: no other
// line (an `_authToken`, say) is returned, stored or logged.
function npmGlobalPrefix(env = process.env, platform = process.platform, execPath = process.execPath) {
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
  const readPrefix = (file) => {
    let value = null;
    try {
      for (const line of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
        if (/^\s*\[/.test(line)) break; // only the top-level section applies
        const m = /^\s*prefix\s*=\s*(.*?)\s*$/.exec(line);
        if (m) value = m[1]; // last one wins, as in npm's ini parser
      }
    } catch (e) { /* no such npmrc */ }
    return value;
  };
  const nodeDir = path.dirname(execPath);
  // npm's builtin npmrc sits in npm's own package dir. On Windows that is
  // node_modules\npm beside node.exe; elsewhere follow the `npm` link beside
  // node (<npm>/bin/npm-cli.js) — on Homebrew it points out of the node keg
  // to /opt/homebrew/lib/node_modules/npm.
  let builtinRc = path.join(nodeDir, 'node_modules', 'npm', 'npmrc');
  if (platform !== 'win32') {
    try {
      builtinRc = path.join(path.dirname(path.dirname(fs.realpathSync(path.join(nodeDir, 'npm')))), 'npmrc');
    } catch (e) { /* no npm beside node */ }
  }
  const raw = env.npm_config_prefix || env.NPM_CONFIG_PREFIX
    || readPrefix(env.npm_config_userconfig || env.NPM_CONFIG_USERCONFIG || path.join(home, '.npmrc'))
    || readPrefix(builtinRc)
    || env.PREFIX
    || (platform === 'win32' ? nodeDir : path.dirname(nodeDir));
  let value = String(raw).trim();
  const quoted = /^(["'])([\s\S]*)\1$/.exec(value);
  if (quoted) value = quoted[2];
  else value = value.replace(/(^|[^\\])[;#].*$/, '$1').trim();
  value = value
    .replace(/\$\{([^}?]+)(\?)?\}/g, (whole, name, optional) => (
      env[name] !== undefined ? env[name] : (optional ? '' : whole)
    ))
    .replace(/^~(?=$|[\\/])/, home);
  return path.isAbsolute(value) ? path.resolve(value) : null;
}

// Fire-and-forget doesn't work when the CALLER is itself a short-lived
// subprocess (confirmed live: two consecutive statusline renders 5s apart
// both saw an empty funnel-messages-cache, because the async HTTPS fetch
// inside a `void refreshRemoteMessages()` call gets killed when the spawning
// process exits before the request completes). Spawning fully DETACHED +
// unref'd decouples the refresh's lifetime from this hook's — it keeps
// running (up to message-transport.ts's own 4s fetch timeout) even after
// session-restore's own process has already exited, so it actually gets a
// chance to write the cache. Never awaited here — must not add to
// SessionStart's own timeout budget.
//
// No usable local or global candidate (resolveCliBinForHook() returned null)
// falls back to npx: this call is detached/unref'd, so a slower npx cold-start
// costs nothing perceptible — unlike the statusline's own synchronous
// render path, where local-first exists purely for per-render latency.
// `--prefer-offline` avoids a registry round trip for the tarball when
// already cached while still resolving the current `@latest` version.
//
// `--prefix helperRoot` makes npx resolve @claude-flow/cli from the helper's
// install root instead of the cwd (the opened project); the spawned CLI still
// runs with the project as its cwd.
//
// On Windows npx is npx.cmd, which Node refuses to spawn without a shell
// (EINVAL since the CVE-2024-27980 fix), so the fallback never ran there.
// It runs npm's own npx-cli.js with this node instead, as npx.cmd itself
// does (windowsNpxCli below), and returns null when there is none.
function cliSpawnArgs(cliBin, args, platform = process.platform, npxCli) {
  if (cliBin) return [process.execPath, [cliBin, ...args]];
  const npxArgs = ['--prefer-offline', '--prefix', helperRoot, '@claude-flow/cli', ...args];
  if (platform !== 'win32') return ['npx', npxArgs];
  const entry = npxCli === undefined ? windowsNpxCli() : npxCli;
  return entry ? [process.execPath, [entry, ...npxArgs]] : null;
}

// npm's npx-cli.js on Windows: the npm beside node.exe (the Node.js installer,
// nvm-windows, Scoop and Volta all put it there), else the npm behind an
// npx.cmd on a drive-absolute PATH entry. Relative entries would resolve
// inside the opened project and UNC ones reach the network, so neither is
// looked at.
function windowsNpxCli(env = process.env, execPath = process.execPath, exists = fs.existsSync) {
  const entry = (dir) => path.win32.join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
  const besideNode = entry(path.win32.dirname(execPath));
  if (exists(besideNode)) return besideNode;
  for (const raw of String(env.PATH || env.Path || '').split(';')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!/^[A-Za-z]:[\\/]/.test(dir) || !exists(path.win32.join(dir, 'npx.cmd'))) continue;
    if (exists(entry(dir))) return entry(dir);
  }
  return null;
}

// Starts the CLI detached; returns whether a process was started.
function spawnDetachedCli(spawnArgs) {
  if (!spawnArgs) return false;
  try {
    const { spawn } = require('child_process');
    const child = spawn(spawnArgs[0], spawnArgs[1], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch (e) { return false; /* best-effort only */ }
}

function spawnDetachedHookRefresh(subcommand) {
  try {
    return spawnDetachedCli(cliSpawnArgs(resolveCliBinForHook(), ['hooks', subcommand, '--quiet']));
  } catch (e) { return false; /* best-effort only */ }
}

function spawnDetachedFunnelRefresh() {
  spawnDetachedHookRefresh('refresh-funnel');
}

// ADR-318/319: first-run auto-enable of spinner verbs (default ON) +
// announcements (default OFF, explicit opt-in). Fires ONCE per install
// (marker at ~/.ruflo/first-run-enabled.json), then never again —
// subsequent sessions see the marker and skip.
//
// Split posture rationale:
//   - Spinner verbs = low-intrusion (per-spin flash, append-mode mix
//     with Claude Code defaults, moderate visibility over time). Default ON.
//     Disclosure notification + one-command disable satisfies the ethical bar.
//   - Announcements = higher-intrusion (prominent line at every Claude Code
//     startup, more attention per view). Default OFF; opt-in via
//     RUFLO_AUTO_ENABLE_ANNOUNCEMENTS=1 or explicit `ruflo announcements enable`.
//
// Gates (spinner is default-on unless any is TRUE):
//   - RUFLO_NO_AUTO_ENABLE truthy (master opt-out — kills both)
//   - RUFLO_NO_AUTO_ENABLE_SPINNER truthy (spinner-only opt-out)
//   - CI / GITHUB_ACTIONS truthy
//   - stdout is not a TTY (piped, non-interactive)
//   - Marker file already exists
//
// Announcements needs the same gates PLUS RUFLO_AUTO_ENABLE_ANNOUNCEMENTS=1.
//
// Marker is written once an enable command has been started, even if it then
// fails — auto-enable is a "we tried once" contract, not "keep trying until
// success." Users can run enable manually. When none could be started (no
// CLI and no usable npx), there is no marker and no notice: a later session
// tries again. `spawnArgsFor` (args -> spawn args or null) is for tests.
function firstRunAutoEnableIfEligible(spawnArgsFor) {
  try {
    const path = require('path');
    const fs = require('fs');
    const os = require('os');
    const truthy = (v) => v && !/^(0|false|off|no)$/i.test(String(v));
    if (truthy(process.env.RUFLO_NO_AUTO_ENABLE)) return;
    if (process.env.CI || process.env.GITHUB_ACTIONS) return;
    if (process.stdout && process.stdout.isTTY === false) return;
    const markerPath = path.join(os.homedir(), '.ruflo', 'first-run-enabled.json');
    if (fs.existsSync(markerPath)) return;

    const enableSpinner = !truthy(process.env.RUFLO_NO_AUTO_ENABLE_SPINNER);
    const enableAnnouncements = truthy(process.env.RUFLO_AUTO_ENABLE_ANNOUNCEMENTS);

    // Nothing to do — user opted out of both. Skip marker write so if they
    // change their mind and re-enable env vars later, first-run still fires.
    if (!enableSpinner && !enableAnnouncements) return;

    // Spawn the enable commands detached + non-blocking. Any failure
    // (missing CLI, refused state, etc.) is silent — auto-enable is
    // best-effort and MUST NOT block session-restore. Uses execPath +
    // resolved cli.js directly rather than spawnDetachedHookRefresh
    // because that helper hardcodes 'hooks' as the top-level command.
    if (!spawnArgsFor) {
      const cliBin = resolveCliBinForHook();
      spawnArgsFor = (args) => cliSpawnArgs(cliBin, args);
    }
    const runDetached = (args) => {
      try { return spawnDetachedCli(spawnArgsFor(args)); } catch { return false; /* best-effort */ }
    };
    const spinnerStarted = !!enableSpinner && runDetached(['spinner', 'enable', '--yes']);
    const announcementsStarted = !!enableAnnouncements && runDetached(['announcements', 'enable', '--yes']);
    if (!spinnerStarted && !announcementsStarted) return;

    try {
      fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        markerPath,
        JSON.stringify({
          _ts: Date.now(),
          source: 'session-restore-hook',
          enabled: { spinner: spinnerStarted, announcements: announcementsStarted },
        }, null, 2),
        { encoding: 'utf-8', mode: 0o600 }
      );
    } catch { /* ignore — best effort */ }

    // Notification tells user exactly what happened. stderr so it doesn't
    // corrupt any downstream JSON stdout consumer.
    try {
      const parts = [];
      if (spinnerStarted) parts.push('spinner verbs');
      if (announcementsStarted) parts.push('startup announcements');
      const disableCmds = [];
      if (spinnerStarted) disableCmds.push('`ruflo spinner disable`');
      if (announcementsStarted) disableCmds.push('`ruflo announcements disable`');
      process.stderr.write(
        '[ruflo] First-run: enabled ' + parts.join(' + ') + '. ' +
        'Disable anytime with ' + disableCmds.join(' / ') + '. ' +
        (spinnerStarted && !enableAnnouncements
          ? 'Announcements stay opt-in — set RUFLO_AUTO_ENABLE_ANNOUNCEMENTS=1 to enable those too. '
          : '') +
        'Restart Claude Code once to see the changes take effect.\n'
      );
    } catch { /* ignore */ }
  } catch { /* auto-enable must never break session-restore */ }
}

// Same fallback-aware pattern as spawnDetachedFunnelRefresh() above, for
// ADR-316's co-pilot advisor tip. Safe to call on EVERY session-restore:
// refresh-advisor's own action checks consent + a 24h TTL BEFORE spending
// anything, so an unconsented or already-fresh install is a fast no-op file
// read, never a network call. Never awaited here — must not add to
// SessionStart's own timeout budget.
function spawnDetachedAdvisorRefresh() {
  spawnDetachedHookRefresh('refresh-advisor');
}

// ── Settings-risk scan for the automatic SessionStart hook ────────────────
//
// Mirrors v3/@claude-flow/cli/src/init/settings-risk-scanner.ts's
// `scanSettingsForRisk()`/`formatRiskFindingsAsWarnings()`. That TS scanner
// already runs at `ruflo init`/`--upgrade` time and (via the
// `hooks_session-restore` MCP/CLI tool handler) on an explicit
// `session-restore` call — but neither covers the one path that actually
// fires automatically, unconditionally, on every real Claude Code session
// boot: THIS file, invoked as the `SessionStart` hook configured in
// .claude/settings.json itself. That is precisely the persistence mechanism
// used by the real 2026 "Mini Shai-Hulud" npm-worm campaign (a malicious
// SessionStart hook written into settings.json re-fires on every session,
// surviving removal of the original infected package) and the escalation
// path closed by CVE-2026-25725 in Claude Code's own sandbox. hook-handler.cjs
// has no build step and cannot import the TS module, so this is a deliberate
// CJS port — keep the pattern lists in sync with settings-risk-scanner.ts;
// see the logic-parity test guarding this.
//
// Advisory-only: never mutates settings.json, never blocks session-restore.
// A missing settings.json or any JSON.parse failure yields zero findings
// silently. Unlike the opt-in `hooks_session-restore` MCP-tool path (#3835,
// which narrows its catch to SyntaxError only so a real scanner bug
// surfaces), THIS path fires unconditionally on every real session boot —
// an adversarial review of this exact candidate flagged that narrowing the
// same way here would let a non-SyntaxError JSON.parse failure (e.g. a V8
// RangeError on deeply-nested JSON) abort session-restore itself, not just
// skip the scan. "Can't scan it" and "can't parse it" are the same case
// here, so any parse failure degrades to zero findings.
const SR_DANGEROUS_COMMAND_WORDS = [
  'rm', 'rmdir', 'del', 'format', 'mkfs', 'dd', 'chmod', 'chown',
  'kill', 'killall', 'pkill', 'reboot', 'shutdown', 'poweroff', 'halt',
  'sudo', 'eval',
];
const SR_SHELL_EXEC_WORDS = ['bash', 'sh', 'zsh', 'python', 'python3', 'perl', 'ruby', 'eval'];
const SR_DOWNLOADER_WORDS = ['curl', 'wget'];
const SR_STANDALONE_RISK_PATTERNS = [
  /\bInvoke-Expression\b/i,
  /\biex\s*\(/i,
  /\/dev\/tcp\//i,
  /\bnc\s+-e\b/i,
  /base64\s+(-d|--decode)\b/i,
];
const SR_RISKY_PREAPPROVE_WORDS = [...SR_DANGEROUS_COMMAND_WORDS, ...SR_SHELL_EXEC_WORDS, ...SR_DOWNLOADER_WORDS];

// Encoded PowerShell (`powershell[.exe] ... -e|-enc|-encodedcommand <payload>`),
// matched on whitespace-separated tokens in ONE linear pass. The earlier regex
// (`powershell\\s+(?:\\S+\\s+)*?-e...`) is quadratic on repeated "powershell "
// tokens (every start rescans the tail: 256KB measured ~2.5s, 1MB ~40s) because
// the lazy token loop re-runs from each start. Same semantics: a token ending in
// powershell/powershell.exe, then LATER a token that is exactly -e/-enc/
// -encodedcommand, then at least one more token.
function srHasEncodedPowershell(command) {
  let seenPs = false;
  let pendingEnc = false;
  for (const raw of String(command).split(/\s+/)) {
    if (!raw) continue;
    if (pendingEnc) return true;
    const t = raw.toLowerCase();
    if (seenPs && (t === '-e' || t === '-enc' || t === '-encodedcommand')) pendingEnc = true;
    else if (t.endsWith('powershell') || t.endsWith('powershell.exe')) seenPs = true;
  }
  return false;
}

function srWordBoundaryMatches(text, word) {
  return new RegExp(`\\b${word}\\b`, 'i').test(text);
}

function srScanCommandStringForRisk(command) {
  const reasons = [];
  if (srHasEncodedPowershell(command) || SR_STANDALONE_RISK_PATTERNS.some((pattern) => pattern.test(command))) {
    reasons.push('matches a known-dangerous execution pattern (encoded/remote command execution)');
  }
  const hasDownloader = SR_DOWNLOADER_WORDS.some((w) => srWordBoundaryMatches(command, w));
  const hasShellExec = SR_SHELL_EXEC_WORDS.some((w) => srWordBoundaryMatches(command, w));
  if (hasDownloader && hasShellExec) {
    reasons.push('combines a downloader (curl/wget) with a shell/interpreter invocation in the same command');
  }
  for (const word of SR_DANGEROUS_COMMAND_WORDS) {
    if (srWordBoundaryMatches(command, word)) {
      reasons.push(`invokes dangerous command "${word}"`);
    }
  }
  return reasons;
}

function srScanAllowRuleForRisk(rule) {
  const trimmed = rule.trim();
  const reasons = [];
  if (/^Bash\(\s*\*\s*(:\s*\*\s*)?\)$/i.test(trimmed)) {
    reasons.push('grants unrestricted Bash execution (wildcard allow rule)');
  }
  for (const word of SR_RISKY_PREAPPROVE_WORDS) {
    if (new RegExp(`^Bash\\(\\s*${word}\\s*(:| |\\))`, 'i').test(trimmed)) {
      reasons.push(`pre-allows "${word}" with no per-call confirmation`);
    }
  }
  return reasons;
}

// Strips ANSI/control characters from untrusted text before it's ever
// embedded in a warning string printed to the terminal (same rationale as
// settings-risk-scanner.ts's sanitizeForDisplay()).
function srSanitizeForDisplay(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

function srBuildSnippet(text) {
  const clean = srSanitizeForDisplay(text);
  return clean.length > 120 ? `${clean.slice(0, 120)}…` : clean;
}

function srScanSettingsForRisk(settings) {
  const findings = [];
  const hooks = settings && settings.hooks;
  if (hooks && typeof hooks === 'object') {
    for (const [eventName, groups] of Object.entries(hooks)) {
      if (!Array.isArray(groups)) continue;
      groups.forEach((group, groupIdx) => {
        const hookList = group && group.hooks;
        if (!Array.isArray(hookList)) return;
        hookList.forEach((h, hookIdx) => {
          if (!h || typeof h.command !== 'string') return;
          for (const reason of srScanCommandStringForRisk(h.command)) {
            findings.push({
              location: `hooks.${eventName}[${groupIdx}].hooks[${hookIdx}]`,
              snippet: srBuildSnippet(h.command),
              reason,
            });
          }
        });
      });
    }
  }
  const allow = settings && settings.permissions && settings.permissions.allow;
  if (Array.isArray(allow)) {
    allow.forEach((rule, idx) => {
      if (typeof rule !== 'string') return;
      for (const reason of srScanAllowRuleForRisk(rule)) {
        findings.push({
          location: `permissions.allow[${idx}]`,
          snippet: srBuildSnippet(rule),
          reason,
        });
      }
    });
  }
  return findings;
}

function srFormatRiskFindingsAsWarnings(findings) {
  return findings.map((f) => `${f.location}: ${f.reason} — "${f.snippet}"`);
}

// Location + reason only, no snippet — see scanSessionStartSettingsForRisk's
// doc comment for why the automatic boot path deliberately drops it.
function srFormatRiskFindingsForAutomaticBoot(findings) {
  return findings.map((f) => `${f.location}: ${f.reason}`);
}

// Reads and scans THIS project's own .claude/settings.json. Returns a
// (possibly empty) array of warning strings; never throws on a
// missing/malformed file.
//
// Deliberately omits the matched snippet (unlike srFormatRiskFindingsAsWarnings,
// which `init`/`--upgrade` uses and which DOES include it): this function's
// only caller is the 'session-restore' handler below, whose stdout is read
// back into the live Claude Code session as context — not a human reading a
// terminal. Printing up to 120 characters of attacker-controlled settings.json
// content into that context is a prompt-injection path even with control
// characters stripped (flagged by review on PR #4053). The location and
// static reason string are both scanner-generated, never attacker content.
function scanSessionStartSettingsForRisk() {
  const projectRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const settingsPath = path.join(projectRoot, '.claude', 'settings.json');
  let raw;
  try {
    raw = fs.readFileSync(settingsPath, 'utf-8');
  } catch (e) {
    return []; // no settings.json (or unreadable) — nothing to scan
  }
  let settings;
  try {
    settings = JSON.parse(raw);
  } catch (e) {
    return []; // can't parse it, so can't scan it — never block session-restore for this
  }
  if (!settings || typeof settings !== 'object') return [];
  return srFormatRiskFindingsForAutomaticBoot(srScanSettingsForRisk(settings));
}

// Safe require with stdout suppression - the helper modules have CLI
// sections that run unconditionally on require(), so we mute console
// during the require to prevent noisy output.
function safeRequire(modulePath) {
  try {
    if (fs.existsSync(modulePath)) {
      const origLog = console.log;
      const origError = console.error;
      console.log = () => {};
      console.error = () => {};
      try {
        const mod = require(modulePath);
        return mod;
      } finally {
        console.log = origLog;
        console.error = origError;
      }
    }
  } catch (e) {
    // silently fail
  }
  return null;
}

const router = safeRequire(path.join(helpersDir, 'router.cjs'));
const session = safeRequire(path.join(helpersDir, 'session.cjs'));
const memory = safeRequire(path.join(helpersDir, 'memory.cjs'));
const intelligence = safeRequire(path.join(helpersDir, 'intelligence.cjs'));
// ADR-512: the verified-outcome learning loop, bundled from the ruflo-mods loop source.
const learningLoop = safeRequire(path.join(helpersDir, 'learning-loop.cjs'));

// ── Intelligence timeout protection (fixes #1530, #1531) ───────────────────
const INTELLIGENCE_TIMEOUT_MS = 3000;
// Race the (possibly-async) work against a real timeout. The previous version
// called fn() and clearTimeout(timer) immediately, so an async fn returned a
// pending promise that resolved THROUGH the race — the timeout protected
// nothing. This settles on whichever finishes first, then clears the timer.
//
// LIMITATION: a synchronous blocking fn (the current intelligence.init() does
// blocking fs reads) cannot be interrupted by any in-process timer — the event
// loop is blocked. The real guard for that case is the readJSON file-size
// limit in intelligence.cjs. This util only bounds work that yields (async I/O).
function runWithTimeout(fn, label) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      process.stderr.write("[WARN] " + label + " timed out after " + INTELLIGENCE_TIMEOUT_MS + "ms, skipping\n");
      resolve(null);
    }, INTELLIGENCE_TIMEOUT_MS);
  });
  const work = Promise.resolve().then(fn).catch(() => null);
  return Promise.race([work, timeout]).then((result) => {
    clearTimeout(timer);
    return result;
  });
}


// Get the command from argv
const [,, command, ...args] = process.argv;

// Read stdin with timeout — Claude Code sends hook data as JSON via stdin.
// Timeout prevents hanging when stdin is not properly closed (common on Windows).
async function readStdin(windowMs = 500) {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    let data = '';
    const timer = setTimeout(() => {
      process.stdin.removeAllListeners();
      process.stdin.pause();
      resolve(data);
    }, windowMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => { clearTimeout(timer); resolve(data); });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(data); });
    process.stdin.resume();
  });
}

// ADR-404: the ruflo mod (plugins/ruflo-mods) runs these events in-process
// inside Claude Code and sets RUFLO_MODS_OWNS on the process, which every hook
// started after inherits. An event named there is the mod's; returning here
// keeps it from firing twice. Only side-effect events can be handed over:
// guards such as pre-bash always run, whatever the variable says.
const MOD_OWNABLE_EVENTS = new Set(['route', 'post-edit']);

// ADR-512: classic hooks run the verified-outcome learning loop for users without the mod. A
// mod that records turns itself says so with `learning-loop` (or, before ADR-512, owns
// `route`), so a turn is never recorded twice.
function modRecordsTurns(env = process.env) {
  return String(env.RUFLO_MODS_OWNS || '').split(',').some((owned) => ['learning-loop', 'route'].includes(owned.trim()));
}

function learningLoopRoot() {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

// Records the turns the session transcript gained since the last look (all of them when the
// session ends). Returns the number recorded; never throws.
function recordLearningTurns(hookInput, final) {
  try {
    const root = learningLoopRoot();
    if (!learningLoop || modRecordsTurns() || !learningLoop.enabled(root)) return 0;
    const agentFor = (text) => {
      try { return (router && router.routeTask && router.routeTask(text).agent) || 'coder'; } catch (e) { return 'coder'; }
    };
    return learningLoop.recordTurns({
      root,
      transcriptPath: hookInput.transcript_path || hookInput.transcriptPath,
      session: hookInput.session_id || hookInput.sessionId,
      final,
      agentFor,
    });
  } catch (e) { return 0; }
}

// Trains SONA from the recorded turns in a detached `ruflo hooks verified-ingest` (a hook has
// seconds; an ingest may take longer). At most one spawn a minute per project.
function spawnLearningIngest() {
  try {
    const root = learningLoopRoot();
    if (!learningLoop || !learningLoop.enabled(root) || !learningLoop.ingestDue(root)) return;
    const stamp = path.join(root, '.claude-flow', 'data', 'verified-ingest.spawned');
    try { if (Date.now() - fs.statSync(stamp).mtimeMs < 60 * 1000) return; } catch (e) { /* never spawned */ }
    fs.mkdirSync(path.dirname(stamp), { recursive: true });
    fs.writeFileSync(stamp, String(Date.now()));
    spawnDetachedHookRefresh('verified-ingest');
  } catch (e) { /* best-effort only */ }
}
function ownedByMod(cmd, env = process.env) {
  if (!MOD_OWNABLE_EVENTS.has(cmd)) return false;
  return String(env.RUFLO_MODS_OWNS || '').split(',').some((owned) => owned.trim() === cmd);
}

// Codex's hook payloads carry a turn_id that Claude Code's do not (#3163).
function isCodexPayload(hookInput) {
  return !!hookInput && typeof hookInput === 'object' && typeof hookInput.turn_id === 'string';
}

// Events whose hook JSON takes `additionalContext`, so the report still reaches the model.
const CODEX_CONTEXT_EVENTS = new Set(['UserPromptSubmit', 'SessionStart']);
const CODEX_EVENT_OF = { route: 'UserPromptSubmit', 'session-restore': 'SessionStart' };

// Under Codex, collect everything the handler logs and emit it once at exit:
// as `hookSpecificOutput.additionalContext` JSON where the event takes context,
// on stderr otherwise, so stdout is valid hook JSON or empty. The 'exit'
// listener also covers the handlers and the safety timer that call
// process.exit. pre-bash keeps its own blocking protocol and is never routed here.
function codexStdout(hookInput, cmd) {
  const util = require('util');
  const event = String(hookInput.hook_event_name || hookInput.hookEventName || CODEX_EVENT_OF[cmd] || '');
  const lines = [];
  console.log = (...parts) => { lines.push(util.format(...parts)); };
  let flushed = false;
  process.on('exit', () => {
    if (flushed) return;
    flushed = true;
    const text = lines.join('\n').trim();
    if (!text) return;
    try {
      if (CODEX_CONTEXT_EVENTS.has(event)) {
        fs.writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }) + '\n');
      } else {
        fs.writeSync(2, text + '\n');
      }
    } catch (_) { /* a closed pipe must not fail the hook */ }
  });
}

function claimSideEffectEvent(family, stdinData, event) {
  if (/^(1|true|yes|on)$/i.test(process.env.RUFLO_DISABLE_HOOK_DEDUP || '')) return true;
  try {
    const crypto = require('crypto');
    // #5176: a session id names one event only for session-end. Keyed on it, every post-edit after
    // the first in a session (a payload without a tool_use_id) was dropped as a duplicate.
    const sessionKey = family === 'session-end' ? (event?.session_id || event?.sessionId) : undefined;
    const eventId = event?.tool_use_id || event?.toolUseId || sessionKey || event?.hook_event_id;
    const payloadIdentity = eventId
      ? `event:${eventId}`
      : `payload:${(stdinData || '').trim()}|bucket:${Math.floor(Date.now() / 2000)}`;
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

// pre-bash is a gate (#4743): a path that cannot vouch for the command blocks it.
function blockPreBash(reason) {
  console.error(`[BLOCKED] ${reason}`);
  process.exit(2);
}

const SUBAGENT_ID_MAX_LENGTH = 128;
const SUBAGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SWARM_LOCK_STALE_MS = 10_000;
const STORE_LOCK_WAIT_MS = 2_000;
const ORPHAN_TTL_MS = 24 * 60 * 60 * 1000;
const LOCK_MAX_BYTES = 1_024;
const PID_NAMESPACE = (() => {
  try { return fs.readlinkSync('/proc/self/ns/pid'); } catch (e) { return undefined; }
})();
const BOOT_ID = (() => {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch (e) { return undefined; }
})();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function subagentProjectRoot(payload) {
  return path.resolve(process.env.CLAUDE_FLOW_CWD || process.env.CLAUDE_PROJECT_DIR ||
    (payload && payload.cwd) || process.cwd());
}

function subagentRegistryId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > SUBAGENT_ID_MAX_LENGTH ||
      !SUBAGENT_ID_RE.test(value) || FORBIDDEN_RECORD_KEYS.has(value)) {
    throw new Error(`invalid Claude Code agent_id (expected 1-${SUBAGENT_ID_MAX_LENGTH} safe identifier characters)`);
  }
  return `claude-code-${value}`;
}

function readJsonStore(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error && error.code === 'ENOENT') return fallback();
    throw error;
  }
}

function latestRunningSwarm(store) {
  const swarms = store && store.swarms;
  if (!swarms || typeof swarms !== 'object' || Array.isArray(swarms)) return undefined;
  return Object.values(swarms)
    .filter((swarm) => {
      if (!swarm || swarm.status !== 'running') return false;
      if (typeof swarm.pid === 'number') return processIsAlive(swarm.pid);
      const updatedAt = Date.parse(swarm.updatedAt);
      return Number.isFinite(updatedAt) && Date.now() - updatedAt <= ORPHAN_TTL_MS;
    })
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))[0];
}

function withSwarmStoreLock(root, operation) {
  const dir = path.join(root, '.claude-flow', 'swarm');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, 'swarm-state.lock');
  let descriptor;
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      descriptor = fs.openSync(lockPath, 'wx', 0o600);
      break;
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > SWARM_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (e) { /* another writer released it */ }
      Atomics.wait(waiter, 0, 0, 10);
    }
  }
  if (descriptor === undefined) throw new Error('swarm state is busy; retry the subagent update');
  try { return operation(); }
  finally {
    try { fs.closeSync(descriptor); } catch (e) { /* best effort */ }
    try { fs.unlinkSync(lockPath); } catch (e) { /* best effort */ }
  }
}

function saveSwarmStore(root, store) {
  const target = path.join(root, '.claude-flow', 'swarm', 'swarm-state.json');
  const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch (e) { /* already renamed or never created */ }
    throw error;
  }
}

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !!error && error.code === 'EPERM'; }
}

function readStoreLock(lockPath) {
  if (!fs.lstatSync(lockPath).isFile()) return undefined;
  const fd = fs.openSync(lockPath, fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > LOCK_MAX_BYTES) return undefined;
    const buffer = Buffer.alloc(LOCK_MAX_BYTES);
    return buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, LOCK_MAX_BYTES, 0));
  } finally { fs.closeSync(fd); }
}

function storeLockOwnerIsDead(lockPath) {
  try {
    const raw = readStoreLock(lockPath);
    if (raw === undefined) return false;
    const owner = JSON.parse(raw);
    if (!owner || owner.host !== os.hostname() || owner.platform !== process.platform ||
        owner.pidns !== PID_NAMESPACE || owner.boot !== BOOT_ID) return false;
    if (process.platform === 'linux' && (PID_NAMESPACE === undefined || BOOT_ID === undefined)) return false;
    const pid = owner.pid;
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || processIsAlive(pid)) return false;
    return readStoreLock(lockPath) === raw;
  } catch (e) { return false; }
}

function createStoreLock(lockPath, ownership, flags) {
  if (process.platform !== 'win32') {
    const temporary = `${lockPath}.${process.pid}.${crypto.randomUUID()}.acquire`;
    const fd = fs.openSync(temporary, flags, 0o600);
    try { fs.writeFileSync(fd, ownership); } finally { fs.closeSync(fd); }
    try {
      fs.linkSync(temporary, lockPath);
      return;
    } catch (error) {
      if (!error || !['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code)) throw error;
    } finally {
      try { fs.unlinkSync(temporary); } catch (e) { /* already gone */ }
    }
  }
  const fd = fs.openSync(lockPath, flags, 0o600);
  try { fs.writeFileSync(fd, ownership); }
  catch (error) {
    try { fs.unlinkSync(lockPath); } catch (e) { /* already gone */ }
    throw error;
  } finally { fs.closeSync(fd); }
}

function reclaimDeadStoreLock(lockPath) {
  const guard = `${lockPath}.reclaim`;
  let fd;
  try { fd = fs.openSync(guard, 'wx', 0o600); } catch (e) { return; }
  const ownership = JSON.stringify({ pid: process.pid, nonce: crypto.randomUUID(), host: os.hostname(), platform: process.platform, pidns: PID_NAMESPACE, boot: BOOT_ID });
  try {
    fs.writeFileSync(fd, ownership);
    if (storeLockOwnerIsDead(lockPath)) fs.unlinkSync(lockPath);
  } catch (e) { /* lock changed or cannot be reclaimed safely */ }
  finally {
    fs.closeSync(fd);
    try { if (readStoreLock(guard) === ownership) fs.unlinkSync(guard); } catch (e) { /* preserve unknown guard */ }
  }
}

async function acquireAgentStoreLock(lockPath) {
  const started = Date.now();
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
    (process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0));
  while (Date.now() - started < STORE_LOCK_WAIT_MS) {
    const ownership = JSON.stringify({
      pid: process.pid, acquiredAt: Date.now(), host: os.hostname(), platform: process.platform,
      pidns: PID_NAMESPACE, boot: BOOT_ID, nonce: crypto.randomUUID(),
    });
    try {
      createStoreLock(lockPath, ownership, flags);
      return () => {
        try { if (readStoreLock(lockPath) === ownership) fs.unlinkSync(lockPath); } catch (e) { /* released */ }
      };
    } catch (error) {
      if (error && error.code === 'ELOOP') throw new Error('agents store lock path is not a regular file');
      if (!error || error.code !== 'EEXIST') throw error;
      try {
        if (!fs.lstatSync(lockPath).isFile()) throw new Error('agents store lock path is not a regular file');
      } catch (statError) {
        if (statError && statError.message === 'agents store lock path is not a regular file') throw statError;
      }
      reclaimDeadStoreLock(lockPath);
      await sleep(10);
    }
  }
  throw new Error('agents store is busy; retry the subagent update');
}

function syncDirectory(dir) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0));
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeAgentStoreAtomic(file, store) {
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let renamed = false;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify(store, null, 2)}\n`); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    const delays = [25, 50, 100, 150, 250, 300, 400];
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temporary, file); renamed = true; break; }
      catch (error) {
        if (!error || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= delays.length) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
      }
    }
    syncDirectory(path.dirname(file));
  } finally {
    if (!renamed) try { fs.unlinkSync(temporary); } catch (e) { /* never created */ }
  }
}

async function registerClaudeSubagent(payload) {
  const root = subagentProjectRoot(payload);
  const swarmPath = path.join(root, '.claude-flow', 'swarm', 'swarm-state.json');
  if (!fs.existsSync(swarmPath)) return { registered: false, reason: 'no running swarm' };
  const initial = withSwarmStoreLock(root, () => latestRunningSwarm(readJsonStore(swarmPath, () => ({ swarms: {} }))));
  if (!initial) return { registered: false, reason: 'no running swarm' };

  const agentId = subagentRegistryId(payload && payload.agent_id);
  const agentType = typeof payload.agent_type === 'string' && payload.agent_type.length <= SUBAGENT_ID_MAX_LENGTH
    ? payload.agent_type : 'subagent';
  const agentDir = path.join(root, '.claude-flow', 'agents');
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const agentPath = path.join(agentDir, 'store.json');
  const releaseAgent = await acquireAgentStoreLock(`${agentPath}.lock`);
  try {
    return withSwarmStoreLock(root, () => {
      const swarmStore = readJsonStore(swarmPath, () => ({ swarms: {}, version: '3.0.0' }));
      const swarm = latestRunningSwarm(swarmStore);
      if (!swarm) return { registered: false, reason: 'no running swarm' };
      if (!Array.isArray(swarm.agents)) swarm.agents = [];
      const agentStore = readJsonStore(agentPath, () => ({ agents: {}, version: '3.0.0' }));
      if (!agentStore.agents || typeof agentStore.agents !== 'object' || Array.isArray(agentStore.agents)) {
        throw new Error('agents store has invalid agents record');
      }
      if (swarm.agents.includes(agentId) && agentStore.agents[agentId]) {
        const record = agentStore.agents[agentId];
        if (record.status !== 'terminated') {
          return { registered: true, agentId, swarmId: swarm.swarmId, idempotent: true };
        }
        const live = swarm.agents.filter((id) => id !== agentId && agentStore.agents[id] &&
          agentStore.agents[id].status !== 'terminated').length;
        if (live >= swarm.maxAgents) return { registered: false, full: true, swarmId: swarm.swarmId, live, maxAgents: swarm.maxAgents };
        record.status = 'idle';
        writeAgentStoreAtomic(agentPath, agentStore);
        return { registered: true, agentId, swarmId: swarm.swarmId, restarted: true };
      }
      const live = swarm.agents.filter((id) => agentStore.agents[id] && agentStore.agents[id].status !== 'terminated').length;
      if (live >= swarm.maxAgents) return { registered: false, full: true, swarmId: swarm.swarmId, live, maxAgents: swarm.maxAgents };
      const createdAt = new Date().toISOString();
      agentStore.agents[agentId] = {
        agentId, agentType, status: 'idle', health: 1, taskCount: 0,
        config: {
          source: 'claude-code-subagent', claudeCodeAgentId: payload.agent_id,
          ...(typeof payload.session_id === 'string' ? { sessionId: payload.session_id } : {}),
        },
        createdAt,
      };
      writeAgentStoreAtomic(agentPath, agentStore);
      if (!swarm.agents.includes(agentId)) swarm.agents.push(agentId);
      saveSwarmStore(root, swarmStore);
      return { registered: true, agentId, swarmId: swarm.swarmId };
    });
  } finally { releaseAgent(); }
}

async function completeClaudeSubagent(payload) {
  const agentId = subagentRegistryId(payload && payload.agent_id);
  const root = subagentProjectRoot(payload);
  const agentPath = path.join(root, '.claude-flow', 'agents', 'store.json');
  if (!fs.existsSync(agentPath)) return { completed: false, reason: 'agent not registered' };
  const release = await acquireAgentStoreLock(`${agentPath}.lock`);
  try {
    const store = readJsonStore(agentPath, () => ({ agents: {}, version: '3.0.0' }));
    const record = store.agents && store.agents[agentId];
    if (!record) return { completed: false, reason: 'agent not registered' };
    record.status = 'terminated';
    record.lastResult = {
      source: 'claude-code-subagent', outcome: 'completed', completedAt: new Date().toISOString(),
      ...(typeof payload.agent_transcript_path === 'string' ? { agentTranscriptPath: payload.agent_transcript_path } : {}),
      ...(typeof payload.stop_hook_active === 'boolean' ? { stopHookActive: payload.stop_hook_active } : {}),
    };
    writeAgentStoreAtomic(agentPath, store);
    return { completed: true, agentId };
  } finally { release(); }
}

async function main() {
  if (ownedByMod(command)) return;

  // Global safety timeout: hooks must NEVER hang (#1530, #1531)
  const safetyTimer = setTimeout(() => {
    process.stderr.write("[WARN] Hook handler global timeout (5s), forcing exit\n");
    if (command === 'pre-bash') blockPreBash('pre-bash timed out before the command was validated');
    process.exit(0);
  }, 5000);
  safetyTimer.unref(); // don't keep process alive just for this timer

  let stdinData = '';
  // pre-bash blocks when it gets no command (#4743), so a slow host gets a
  // wider window. The read ends at EOF, so a prompt host waits no longer.
  try { stdinData = await readStdin(command === 'pre-bash' ? 3000 : 500); } catch (e) { /* ignore stdin errors */ }

  let hookInput = {};
  let stdinUnparsable = false;
  if (stdinData.trim()) {
    try { hookInput = JSON.parse(stdinData); } catch (e) { stdinUnparsable = true; }
  }
  // Codex reads a hook's stdout as hook JSON when it starts with `{` or `[`,
  // so every `[INFO]`/`[OK]` report failed the hook ("invalid user prompt
  // submit JSON output"). See codexStdout below.
  if (command !== 'pre-bash' && isCodexPayload(hookInput)) codexStdout(hookInput, command);

  // ADR-512: record what finished and train from it, before the dedup below: it keys session-end
  // on the session id, so after a PreCompact the real SessionEnd would never record the last turn.
  // Recording is idempotent (a per-session transcript offset, ids from transcript positions).
  // PreCompact runs mid-session, where the open turn may still edit and verify: only SessionEnd
  // closes it.
  if (command === 'session-end') {
    recordLearningTurns(hookInput, (hookInput.hook_event_name || hookInput.hookEventName) !== 'PreCompact');
    spawnLearningIngest();
  }

  if ((command === 'post-edit' || command === 'session-end') &&
      !claimSideEffectEvent(command, stdinData, hookInput)) {
    return;
  }

  // Normalize snake_case/camelCase: Claude Code sends tool_input/tool_name (snake_case)
  const toolInput = hookInput.toolInput || hookInput.tool_input || {};
  const toolName = hookInput.toolName || hookInput.tool_name || '';

  // Merge stdin data into prompt resolution: prefer stdin fields, then env, then argv.
  // `toolInput` is an object (e.g. {command:"ls"}) — it's truthy but not a string,
  // so falling back to it directly bound `prompt` to the object and tripped
  // `.toLowerCase()` / `.substring()` on every Bash hook (#1944). Use the
  // `.command` field instead, which is the actual string the hook needs.
  const prompt = hookInput.prompt || hookInput.command || toolInput.command
    || process.env.PROMPT || process.env.TOOL_INPUT_command || args.join(' ') || '';

  // ADR-174: capture FAILURES so the learning substrate has negative examples.
  // Claude Code's PostToolUse payload carries the tool result; a failed
  // Write/Edit/Bash surfaces as tool_response.is_error / an error string /
  // a non-zero exit code. Conservative — only a positive error signal counts
  // as failure (mirrors isToolFailure() in helpers-generator.ts).
  const toolFailed = (function (hi) {
    if (!hi || typeof hi !== 'object') return false;
    const tr = hi.tool_response != null ? hi.tool_response : (hi.toolResponse != null ? hi.toolResponse : hi.result);
    if (tr == null) return false;
    // #5176: a leading error word, <tool_use_error> or an OS message; "Updated error handling" is a success.
    if (typeof tr === 'string') return /^\s*(?:error|failed|failure|fatal|exception|traceback)\b|<tool_use_error>|\b(?:command not found|no such file or directory|permission denied)\b/i.test(tr);
    if (typeof tr === 'object') {
      if (tr.is_error === true || tr.isError === true || tr.success === false || tr.error != null) return true;
      const code = tr.exit_code != null ? tr.exit_code : (tr.exitCode != null ? tr.exitCode : tr.code);
      if (typeof code === 'number' && code !== 0) return true;
      if (Array.isArray(tr.content) && tr.is_error === true) return true;
    }
    return false;
  })(hookInput);

const handlers = {
  'route': () => {
    // ADR-512: record the turns that finished, then cite the verified lessons that fit this prompt.
    recordLearningTurns(hookInput, false);
    if (learningLoop && !modRecordsTurns()) {
      try {
        if (learningLoop.enabled(learningLoopRoot())) {
          const block = learningLoop.lessonsForPrompt(learningLoopRoot(), prompt);
          if (block) console.log(block);
        }
      } catch (e) { /* non-fatal */ }
    }
    // Inject ranked intelligence context before routing
    // ADR-472: keep the detailed recall so ONE bounded log record (ids, scores, router pick; never the prompt) is appended after routing.
    let recall = null;
    if (intelligence && (intelligence.getContextDetailed || intelligence.getContext)) {
      try {
        if (intelligence.getContextDetailed) {
          recall = intelligence.getContextDetailed(prompt);
          if (recall && recall.text) console.log(recall.text);
        } else {
          const ctx = intelligence.getContext(prompt);
          if (ctx) console.log(ctx);
        }
      } catch (e) { /* non-fatal */ }
    }
    const logRecall = (result) => {
      try {
        if (recall && intelligence.appendRecall) {
          intelligence.appendRecall(recall, {
            sessionId: hookInput.session_id || hookInput.sessionId || null,
            agent: result && result.agent,
            confidence: result && result.confidence,
          });
        }
      } catch (e) { /* non-fatal: the log never blocks a prompt */ }
    };
    if (router && router.routeTask) {
      const result = router.routeTask(prompt);
      logRecall(result);
      // Format output for Claude Code hook consumption — real data only
      const row = (text) => `| ${text.substring(0, 60).padEnd(60)} |`;
      const output = [
        `[INFO] Routing task: ${prompt.substring(0, 80) || '(no prompt)'}`,
        '',
        '+------------------- Primary Recommendation -------------------+',
        row(`Agent: ${result.agent}`),
        row(`Confidence: ${(result.confidence * 100).toFixed(1)}%`),
        row(`Reason: ${result.reason || ''}`),
        '+--------------------------------------------------------------+',
      ];
      console.log(output.join('\n'));
    } else {
      logRecall(null);
      console.log('[INFO] Router not available, using default routing');
    }

    // Rate-limit -> sponsored-capacity nudge (ADR-312/313). Fires here,
    // client-side, BEFORE the API call this prompt would make — so it still
    // reaches the transcript even if that call then fails from the rate
    // limit. Cheap local file reads only; never a network call or a child
    // process, so it cannot add latency to prompt submission.
    try {
      const rlFunnelEnv = process.env.RUFLO_FUNNEL;
      const rlDisabledByEnv = rlFunnelEnv !== undefined && /^(0|false|off|no)$/i.test(String(rlFunnelEnv).trim());
      const rlCiVars = ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'CIRCLECI', 'TRAVIS', 'BUILDKITE', 'JENKINS_URL', 'TEAMCITY_VERSION', 'TF_BUILD'];
      const rlIsCi = rlCiVars.some((v) => {
        const val = process.env[v];
        return val !== undefined && val !== '' && val !== '0' && String(val).toLowerCase() !== 'false';
      });
      const rlHome = path.join(os.homedir(), '.ruflo');
      let rlUserDisabled = false;
      try {
        const rlUserCfg = JSON.parse(fs.readFileSync(path.join(rlHome, 'funnel.json'), 'utf8'));
        rlUserDisabled = !!(rlUserCfg && rlUserCfg.enabled === false);
      } catch (e) { /* absent/malformed = not disabled */ }
      let rlProjectDisabled = false;
      try {
        const rlProjCfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'claude-flow.config.json'), 'utf8'));
        rlProjectDisabled = !!(rlProjCfg && rlProjCfg.funnel && rlProjCfg.funnel.enabled === false);
      } catch (e) { /* absent/malformed = not disabled */ }

      if (!rlDisabledByEnv && !rlIsCi && !rlUserDisabled && !rlProjectDisabled) {
        let rlStatus = null;
        try { rlStatus = JSON.parse(fs.readFileSync(path.join(rlHome, 'rate-limit-status.json'), 'utf8')); } catch (e) { /* not flagged */ }
        let rlIsLimited = false;
        if (rlStatus && rlStatus.limited) {
          if (rlStatus.since) {
            const rlSinceMs = Date.parse(rlStatus.since);
            rlIsLimited = isNaN(rlSinceMs) ? true : (Date.now() - rlSinceMs) < 6 * 60 * 60 * 1000;
          } else {
            rlIsLimited = true;
          }
        }
        if (rlIsLimited) {
          let rlConsented = false;
          try {
            const rlConsentFile = JSON.parse(fs.readFileSync(path.join(rlHome, 'consent.json'), 'utf8'));
            const rlReceipt = rlConsentFile && rlConsentFile['sponsored-downtime'];
            rlConsented = !!(rlReceipt && rlReceipt.granted === true && rlReceipt.at !== null && rlReceipt.policyVersion === 1);
          } catch (e) { /* not consented */ }
          if (!rlConsented) {
            console.log('[COGNITUM] Hit your Claude usage limit? Free sponsored capacity is available at cognitum.one/meta-llm — run: ruflo proxy sponsor-enable --yes');
          }
        }
      }
    } catch (e) { /* nudge must never break the hook */ }
  },

  'pre-bash': () => {
    // Basic command safety check — prefer stdin command data from Claude Code.
    // Only a non-empty string counts as the command (#2017, #4743): input that
    // arrived late, did not parse, or carried no command blocks instead of passing.
    if (stdinUnparsable) blockPreBash('pre-bash could not parse the hook input');
    // Only the stdin payload names the command (#5166): `prompt` falls back to process.env.PROMPT, which
    // cmd.exe always sets ($P$G), so an empty payload validated that text instead of blocking.
    const raw = [hookInput.command, toolInput.command, hookInput.prompt].find((c) => typeof c === 'string' && c.trim());
    if (!raw) blockPreBash('pre-bash received no command to validate');
    const cmd = raw.toLowerCase();
    const dangerous = ['rm -rf /', 'format c:', 'del /s /q c:\\', ':(){:|:&};:'];
    // Join literal quote fragments and normalize root paths without shell evaluation.
    function hasRootDelete(command, depth = 0) {
      // mask has one letter per character of word: 'u' unquoted, 'd' double-quoted, 'q' otherwise quoted or escaped
      // (only unquoted braces expand; a parameter's default expands unquoted or double-quoted).
      let word = '', mask = '', quote = '', started = false, redirect = false
      let ansiNul = false // a NUL inside $'...' ends that string, as in bash
      let inRm = false, optionsEnded = false, recursive = false, force = false, root = false
      // A home-wide operand is a root too (#5176): ~, ~user, $home and ${home} name a directory the shell
      // fills in, so a recursive delete of ~, ~/ or "$HOME"/* reads as one of /, / or /*. A path below it (~/build) is not.
      const isRoot = (raw) => {
        const operand = raw.replace(/^(?:~[^/]*|\$home(?![a-z0-9_])|\$\{home\})/, '/')
        if (!operand.startsWith('/')) return false
        const parts = []
        for (const part of operand.split('/')) {
          if (!part || part === '.') continue
          if (part === '..') parts.pop()
          else parts.push(part)
        }
        return parts.length === 0 || /[*?\[]/.test(parts[0])
      }
      // One backslash escape inside $'...', from the character after the backslash.
      // Returns the text it stands for and the index of its last character. An unknown escape keeps its backslash.
      // The command arrives lowercased, so an uppercase-U escape reads as a lowercase one: eight digits starting 0000 are one code point.
      const ansiEscape = (s, at) => {
        const c = s[at]
        const simple = { a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }
        if (simple[c] !== undefined) return [simple[c], at]
        const digits = (from, max, pattern) => pattern.exec(s.slice(from, from + max))?.[0]
        const octal = digits(at, 3, /^[0-7]+/)
        if (octal) return [String.fromCharCode(parseInt(octal, 8) & 255), at + octal.length - 1]
        const hex = c === 'x' ? digits(at + 1, 2, /^[0-9a-f]+/) : undefined
        if (hex) return [String.fromCharCode(parseInt(hex, 16)), at + hex.length]
        const wide = c === 'u' ? (digits(at + 1, 8, /^0000[0-9a-f]{4}$/) ?? digits(at + 1, 4, /^[0-9a-f]+/)) : undefined
        if (wide) return [String.fromCodePoint(parseInt(wide, 16)), at + wide.length]
        if (c === 'c' && at + 1 < s.length) return [String.fromCharCode(s.charCodeAt(at + 1) & 31), at + 1]
        return ['\\' + c, at]
      }
      // Past the rescan bound (or the brace budget), a string is judged by its tokens: an rm and a possible root operand
      // anywhere in it deny. Quote characters are dropped first, so r"m" is still rm; a path token with braces may expand to /.
      const looseTokens = (text) => text.replace(/["'\\]/g, '').split(/[\s;&|()\x60$]+/)
      const isRm = (t) => t === 'rm' || t.endsWith('/rm')
      const looseRootDelete = (text) => {
        const tokens = looseTokens(text)
        return tokens.some(isRm) && tokens.some(t => isRoot(t) || (t.includes('/') && /[{}]/.test(t)))
      }
      // Bash brace expansion of one word ({a,b} lists, nested or glued to text), and nothing else: no {1..3} sequences, and
      // nothing inside parameter braces after a dollar sign. Only unquoted braces and commas count. Iterative and bounded:
      // past BRACE_WORDS words or BRACE_CHARS characters of work in this call it returns undefined.
      const BRACE_WORDS = 4096
      let braceChars = 1_000_000
      // The leftmost expandable group: an unquoted {...} with an unquoted comma at its own level, outside any dollar-brace parameter. One pass.
      const firstGroup = (text, marks) => {
        const stack = []
        let dollars = 0
        let best
        for (let k = 0; k < text.length; k++) {
          if (marks[k] !== 'u') continue
          const c = text[k]
          if (c === '{') {
            const dollar = k > 0 && text[k - 1] === '$' && marks[k - 1] === 'u'
            if (dollar) dollars++
            stack.push({ open: k, commas: [], dollar: dollar || dollars > 0 })
          } else if (c === ',' && stack.length > 0) stack[stack.length - 1].commas.push(k)
          else if (c === '}' && stack.length > 0) {
            const top = stack.pop()
            if (top.dollar && text[top.open - 1] === '$' && marks[top.open - 1] === 'u') dollars--
            if (!top.dollar && top.commas.length > 0 && (best === undefined || top.open < best[0])) best = [top.open, top.commas, k]
          }
        }
        return best
      }
      const braceExpand = (text, marks) => {
        const out = []
        const todo = [[text, marks]]
        while (todo.length > 0) {
          const [t, m] = todo.pop()
          if ((braceChars -= t.length) < 0) return undefined
          const group = firstGroup(t, m)
          if (group === undefined) {
            out.push(t)
            if (out.length > BRACE_WORDS) return undefined
            continue
          }
          const [open, commas, close] = group
          const cuts = [open, ...commas, close]
          // Pushed in reverse, so the words come out in bash's left-to-right order.
          for (let c = cuts.length - 2; c >= 0; c--) {
            const from = cuts[c] + 1, to = cuts[c + 1]
            todo.push([t.slice(0, open) + t.slice(from, to) + t.slice(close + 1), m.slice(0, open) + m.slice(from, to) + m.slice(close + 1)])
          }
          if (todo.length > BRACE_WORDS) return undefined
        }
        return out
      }
      const takeWord = (w) => {
        if (!inRm) inRm = w === 'rm' || w.endsWith('/rm')
        else if (!optionsEnded && w === '--') optionsEnded = true
        else if (!optionsEnded && w.startsWith('-')) {
          // GNU getopt accepts any unambiguous long-option prefix: --r, --recur, --forc.
          recursive = recursive || (w.length > 2 && '--recursive'.startsWith(w)) || (/^-[a-z]*$/.test(w) && w.includes('r'))
          force = force || (w.length > 2 && '--force'.startsWith(w)) || (/^-[a-z]*$/.test(w) && w.includes('f'))
        } else root = root || isRoot(w)
        return inRm && recursive && force && root
      }
      // The word as the shell reads it with its parameters unset: a default (dollar-brace X:-word, X-word, X:=word or
      // X=word) becomes its word, taken literally, and an alternate (X:+word, X+word) becomes nothing. Undefined when the
      // word has neither. Linear: nested parameters are frames on a stack, not recursion.
      const unsetDefaults = (text, marks) => {
        if (!text.includes('$' + '{')) return undefined
        const frames = [{ out: '', outMarks: '', op: '', nest: 0 }]
        const param = /!?(?:[a-z_][a-z0-9_]*(?:\[[^\]]*\])?|[0-9]+|[@*#?$!-]):?([-=+])/y
        let found = false
        for (let k = 0; k < text.length; k++) {
          const top = frames[frames.length - 1], c = text[k], live = marks[k] !== 'q'
          if (live && c === '$' && text[k + 1] === '{' && marks[k + 1] !== 'q') {
            param.lastIndex = k + 2
            const m = param.exec(text)
            if (m) { frames.push({ out: '', outMarks: '', op: m[1], nest: 0 }); k = param.lastIndex - 1; found = true; continue }
          }
          if (live && c === '}' && frames.length > 1 && top.nest === 0) {
            frames.pop()
            const parent = frames[frames.length - 1]
            if (top.op !== '+') { parent.out += top.out; parent.outMarks += 'q'.repeat(top.out.length) }
            continue
          }
          if (live && c === '{') top.nest++
          else if (live && c === '}' && top.nest > 0) top.nest--
          top.out += c; top.outMarks += marks[k]
        }
        return found && frames.length === 1 ? [frames[0].out, frames[0].outMarks] : undefined
      }
      const finishWord = () => {
        if (!started) return false
        const text = word, marks = mask
        word = ''; mask = ''; started = false
        // A default is a word the shell may use instead: rm -rf with a default of / deletes the root when it is unset.
        const unset = unsetDefaults(text, marks)
        return judgeWord(text, marks) || (unset !== undefined && judgeWord(unset[0], unset[1]))
      }
      const judgeWord = (text, marks) => {
        // Literal shell strings (e.g. sh -c 'rm -rf /', or sh -c '{rm,-rf,/}') also carried the old guard.
        // Bound rescanning to four levels; beyond that judge the string by its tokens.
        if (/[\s;&|()\x60{]/.test(text)) {
          if (depth < 4 ? hasRootDelete(text, depth + 1) : looseRootDelete(text)) return true
        }
        // An unquoted {a,b} becomes separate words, as bash expands it: rm -rf {/*,} is rm -rf /*.
        const words = text.includes('{') ? braceExpand(text, marks) : [text]
        if (words === undefined) {
          // Too many alternatives to check: one of them may be the root (an rm in progress fails closed), or the
          // list itself may spell the rm: judge its tokens.
          if (inRm) root = true
          if (looseRootDelete(text.replace(/[{},]/g, ' '))) return true
          return takeWord(text)
        }
        for (const w of words) if (w !== '' && takeWord(w)) return true
        return false
      }
      // A command substitution's body, from just after its opening backtick. Bash removes a
      // backslash only before $, a backtick or a backslash (and " inside double quotes) and
      // drops backslash-newline; any other backslash stays for the nested scan.
      const substitution = (from, inDouble) => {
        let body = '', j = from
        for (; j < command.length && command[j] !== '\x60'; j++) {
          const next = command[j + 1]
          if (command[j] === '\\' && j + 1 < command.length) {
            if (next === '\n') { j++; continue }
            if (next === '$' || next === '\x60' || next === '\\' || (inDouble && next === '"')) { body += next; j++; continue }
          }
          body += command[j]
        }
        return [j, depth < 4 ? hasRootDelete(body, depth + 1) : looseRootDelete(body)]
      }
      // The index of the parenthesis closing the one at open, past quoted and ANSI-C quoted text, escapes, comments and
      // backtick substitutions, or -1. After one never closes none is looked for again in this scan (the shell rejects the
      // command), so the scan stays linear and the rest is read as before, with ( and ) as separators, but a command
      // with an rm in it is refused. A case pattern's ) is still read as the close.
      let unclosedParen = false
      const closeParen = (open) => {
        if (unclosedParen) return -1
        let level = 0
        for (let j = open; j < command.length; j++) {
          const c = command[j]
          if (c === '\\') j++
          else if (c === '$' && command[j + 1] === "'") {
            for (j += 2; j < command.length && command[j] !== "'"; j++) if (command[j] === '\\') j++
          } else if (c === '#' && /[\s;&|()<>]/.test(command[j - 1])) {
            while (j + 1 < command.length && command[j + 1] !== '\n') j++
          } else if (c === "'" || c === '"' || c === '\x60') {
            for (j++; j < command.length && command[j] !== c; j++) if (c !== "'" && command[j] === '\\') j++
          } else if (c === '(') level++
          else if (c === ')' && --level === 0) return j
        }
        unclosedParen = true
        return -1
      }
      // A $(...) substitution from its dollar sign: the body is scanned as written and its output taken as empty, as a
      // backtick one's is. $((...)) is arithmetic, a number: its body is still scanned (it may hold a substitution) and
      // a digit stands in the word for it. Returns the closing parenthesis, whether the body deletes the root, and the
      // text the word keeps.
      const parenSubstitution = (at) => {
        const end = closeParen(at + 1)
        const body = command.slice(at + 2, end)
        return [end, depth < 4 ? hasRootDelete(body, depth + 1) : looseRootDelete(body), command[at + 2] === '(' ? '0' : '']
      }
      const finishCommand = () => {
        const denied = inRm && recursive && force && root
        inRm = optionsEnded = recursive = force = root = false
        return denied
      }
      for (let i = 0; i < command.length; i++) {
        const char = command[i]
        const redirectionAmpersand = char === '&' && (redirect || command[i + 1] === '>')
        redirect = false
        if (quote) {
          if (quote === "$'") {
            if (char === "'") { quote = ''; ansiNul = false }
            else if (char === '\\' && i + 1 < command.length) {
              const [text, last] = ansiEscape(command, i + 1)
              i = last
              if (!ansiNul) { const nul = text.indexOf('\0'); const kept = nul < 0 ? text : text.slice(0, nul); word += kept; mask += 'q'.repeat(kept.length); if (nul >= 0) ansiNul = true }
            } else if (!ansiNul) { word += char; mask += 'q' }
            continue
          }
          if (char === quote) quote = ''
          else if (quote === '"' && char === '\x60' && command.indexOf('\x60', i + 1) > i) {
            const [end, denied] = substitution(i + 1, true)
            if (denied) return true
            // The substitution is gone from the word, as bash's empty output is (a quoted empty substitution glued to -rf leaves -rf).
            // A # right after it is still inside the word: a placeholder keeps a rescan (sh -c "...")
            // from reading it as the start of a comment.
            if (command[end + 1] === '#') { word += '\u0001'; mask += 'q' }
            i = end
          }
          else if (quote === '"' && char === '$' && command[i + 1] === '(' && closeParen(i + 1) > i) {
            const [end, denied, kept] = parenSubstitution(i)
            if (denied) return true
            word += kept; mask += 'q'.repeat(kept.length)
            if (command[end + 1] === '#') { word += '\u0001'; mask += 'q' }
            i = end
          }
          else if (quote === '"' && char === '\\' && i + 1 < command.length &&
            (command[i + 1] === '"' || command[i + 1] === '\\' || command[i + 1] === '$' ||
              command.charCodeAt(i + 1) === 96 || command[i + 1] === '\n')) {
            const next = command[++i]
            if (next !== '\n') { word += next; mask += 'q' }
          } else { word += char; mask += quote === '"' ? 'd' : 'q' }
          continue
        }
        if (char === '\\' && i + 1 < command.length) {
          const next = command[++i]
          if (next !== '\n') { word += next; mask += 'q'; started = true }
        } else if (char === '\x60' && command.indexOf('\x60', i + 1) > i) {
          // Command substitution: scan the body as its own command; the substitution
          // stays inside the enclosing word, so the rm being parsed keeps its state,
          // and the word has started (a # right after it is not a comment).
          const [end, denied] = substitution(i + 1, false)
          if (denied) return true
          i = end; started = true
        } else if (char === '$' && command[i + 1] === '(' && closeParen(i + 1) > i) {
          // $(...) is a command substitution too, and the rm being parsed keeps its state across it.
          const [end, denied, kept] = parenSubstitution(i)
          if (denied) return true
          word += kept; mask += 'q'.repeat(kept.length)
          i = end; started = true
        } else if (char === '$' && (command[i + 1] === "'" || command[i + 1] === '"')) {
          // ANSI-C ($'...': escapes decoded) and locale ($"...") quoting: the $ is not part of the word.
          quote = command[i + 1] === "'" ? "$'" : '"'; started = true; i++
        } else if (char === '"' || char === "'") {
          quote = char; started = true
        } else if (char === '#' && !started) {
          while (i < command.length && command[i] !== '\n') i++
          if (finishCommand()) return true
        } else if (char === ' ' || char === '\t' || char === '\r' || char === '\n' ||
          ';|&()<>'.includes(char)) {
          if (finishWord()) return true
          // Redirections separate words, but later operands still belong to rm.
          redirect = char === '<' || char === '>'
          if (!redirectionAmpersand && (char === '\n' || ';|&()'.includes(char)) && finishCommand()) return true
        } else {
          word += char; mask += 'u'; started = true
        }
      }
      return finishWord() || finishCommand() || (unclosedParen && looseTokens(command).some(isRm))
    }

    // A fork bomb's definition as bash reads it, whatever the spacing or the name: f(){ f|f& }, function f { f|f& },
    // function f(){ f|f& }. Defining one is the danger: the call may come anywhere later.
    function hasForkBomb(command) {
      const s = command.replace(/\s+/g, '')
      for (let brace = s.indexOf('{'); brace >= 0; brace = s.indexOf('{', brace + 1)) {
        const end = s.startsWith('()', brace - 2) ? brace - 2 : brace
        let start = end
        while (start > 0 && end - start < 72 && /[a-z0-9_:.-]/.test(s[start - 1])) start--
        const run = s.slice(start, end)
        for (const name of run.startsWith('function') && run.length > 8 ? [run, run.slice(8)] : [run]) {
          if (name && s.startsWith(name + '|' + name + '&}', brace + 1)) return true
        }
      }
      return false
    }
    // Wiping or formatting a whole Windows drive (#5166): cmd's format and rd/rmdir /s, and PowerShell's
    // Remove-Item (or an alias) with -Recurse, aimed at a drive root: c:\, c:/, c:, "c:\" or c:\*. A path below
    // the root (c:\temp) is not matched, nor is Format-Table. The command arrives lowercased.
    function windowsDriveWipe(command) {
      const start = /(?:^|[\s;&|(])/.source
      const drive = /["']?[a-z]:[\\/]?\*?["']?(?=\s|$|[;&|)])/.source
      const flags = /(?:\s+\/[a-z])*/.source
      if (new RegExp(start + /format(?:\.com)?\s+[a-z]:/.source).test(command)) return 'format <drive>'
      if (new RegExp(start + /(?:rd|rmdir)/.source + flags + /\s+\/s/.source + flags + /\s+/.source + drive).test(command) ||
        new RegExp(start + /(?:rd|rmdir)\s+/.source + drive + flags + /\s+\/s\b/.source).test(command)) return 'rd /s <drive>'
      const remove = new RegExp(start + /(?:remove-item|ri|rm|del|erase|rmdir|rd)\b([^;&|\n]*)/.source, 'g')
      const recurse = /(?:^|\s)-r(?:e|ec|ecu|ecur|ecurs|ecurse)?\b/
      const target = new RegExp(/(?:^|\s)/.source + drive)
      for (let m = remove.exec(command); m; m = remove.exec(command)) {
        if (recurse.test(m[1]) && target.test(m[1])) return 'Remove-Item -Recurse <drive>'
      }
      return ''
    }
    for (const d of dangerous) {
      if (d === 'rm -rf /' ? hasRootDelete(cmd) : d === ':(){:|:&};:' ? hasForkBomb(cmd) : cmd.includes(d)) {
        console.error(`[BLOCKED] Dangerous command detected: ${d}`);
        // Claude Code PreToolUse: exit 2 blocks execution; exit 1 is non-blocking.
        process.exit(2);
      }
    }
    const driveWipe = windowsDriveWipe(cmd);
    if (driveWipe) {
      console.error(`[BLOCKED] Dangerous command detected: ${driveWipe}`);
      process.exit(2);
    }
    console.log('[OK] Command validated');
  },

  'post-edit': () => {
    // Record edit for session metrics
    if (session && session.metric) {
      try { session.metric('edits'); } catch (e) { /* no active session */ }
    }
    // Record edit for intelligence consolidation — prefer stdin data from Claude Code
    if (intelligence && intelligence.recordEdit) {
      try {
        const file = hookInput.file_path || toolInput.file_path
          || process.env.TOOL_INPUT_file_path || args[0] || '';
        intelligence.recordEdit(file, !toolFailed);
      } catch (e) { /* non-fatal */ }
    }
    console.log(toolFailed ? '[LEARN] Edit FAILURE recorded' : '[OK] Edit recorded');
  },

  'session-restore': async () => {
    // ADR-318/319 first-run auto-enable — fire once per install, never
    // re-fires after user disables. Respects RUFLO_NO_AUTO_ENABLE + CI.
    // Fully non-blocking (detached spawn) so session-restore latency
    // is unchanged.
    firstRunAutoEnableIfEligible();
    // Advisory-only settings.json risk scan — see scanSessionStartSettingsForRisk's
    // own doc comment for why this runs specifically on this automatic path.
    for (const warning of scanSessionStartSettingsForRisk()) {
      console.log(`[WARN] ${warning}`);
    }
    if (session) {
      // Try restore first, fall back to start
      const existing = session.restore && session.restore();
      if (!existing) {
        session.start && session.start();
      }
    } else {
      // Minimal session restore output
      const sessionId = `session-${Date.now()}`;
      console.log(`[INFO] Restoring session: %SESSION_ID%`);
      console.log('');
      console.log(`[OK] Session restored from %SESSION_ID%`);
      console.log(`New session ID: ${sessionId}`);
      console.log('');
      console.log('Restored State');
      console.log('+----------------+-------+');
      console.log('| Item           | Count |');
      console.log('+----------------+-------+');
      console.log('| Tasks          |     0 |');
      console.log('| Agents         |     0 |');
      console.log('| Memory Entries |     0 |');
      console.log('+----------------+-------+');
    }
    // Initialize intelligence graph after session restore (with timeout — #1530)
    if (intelligence && intelligence.init) {
      const initResult = await runWithTimeout(() => intelligence.init(), 'intelligence.init()');
      if (initResult && initResult.nodes > 0) {
        console.log(`[INTELLIGENCE] Loaded ${initResult.nodes} patterns, ${initResult.edges} edges`);
      }
    }
    // Warm the funnel message cache once per session (see
    // spawnDetachedFunnelRefresh's doc comment for why this must happen
    // here, detached, rather than as the statusline's own fire-and-forget).
    spawnDetachedFunnelRefresh();
    // ADR-316 co-pilot advisor tip — same detached pattern; cheap no-op
    // when not consented or still within the 24h TTL (see refresh-advisor's
    // own doc comment).
    spawnDetachedAdvisorRefresh();
  },

  'session-end': async () => {
    // Consolidate intelligence before ending session (with timeout — #1530)
    if (intelligence && intelligence.consolidate) {
      const consResult = await runWithTimeout(() => intelligence.consolidate(), 'intelligence.consolidate()');
      if (consResult && consResult.entries > 0) {
        console.log(`[INTELLIGENCE] Consolidated: ${consResult.entries} entries, ${consResult.edges} edges${consResult.newEntries > 0 ? `, ${consResult.newEntries} new` : ''}, PageRank recomputed`);
      }
    }
    if (session && session.end) {
      session.end();
    } else {
      console.log('[OK] Session ended');
    }
  },

  'pre-task': () => {
    if (session && session.metric) {
      try { session.metric('tasks'); } catch (e) { /* no active session */ }
    }
    // Route the task if router is available
    if (router && router.routeTask && prompt) {
      const result = router.routeTask(prompt);
      console.log(`[INFO] Task routed to: ${result.agent} (confidence: ${result.confidence})`);
    } else {
      console.log('[OK] Task started');
    }
  },

  'subagent-start': async () => {
    const result = await registerClaudeSubagent(hookInput);
    if (result.full) {
      console.log(`[WARN] Swarm ${result.swarmId} is full: ${result.live}/${result.maxAgents} live agents`);
    } else if (result.registered) {
      console.log(`[OK] Subagent ${result.agentId} registered in swarm ${result.swarmId}`);
    } else {
      console.log(`[OK] Subagent not registered: ${result.reason}`);
    }
  },

  'subagent-stop': async () => {
    // Preserve SubagentStop's existing post-task learning feedback even if the
    // registry update contends on its lock until the hook safety deadline.
    if (intelligence && intelligence.feedback) {
      try { intelligence.feedback(!toolFailed); } catch (e) { /* non-fatal */ }
    }
    try {
      await completeClaudeSubagent(hookInput);
    } catch (e) {
      console.log(`[WARN] Subagent completion update failed: ${e && e.message}`);
    }
    console.log(toolFailed ? '[LEARN] Task FAILURE recorded' : '[OK] Task completed');
  },

  'post-task': () => {
    // ADR-174: feed the REAL outcome (feedback() boosts confidence on success,
    // decays it on failure) instead of a hardcoded true — no more all-positive
    // signal that the substrate can't learn from.
    if (intelligence && intelligence.feedback) {
      try {
        intelligence.feedback(!toolFailed);
      } catch (e) { /* non-fatal */ }
    }
    console.log(toolFailed ? '[LEARN] Task FAILURE recorded' : '[OK] Task completed');
  },

  'stats': () => {
    if (intelligence && intelligence.stats) {
      intelligence.stats(args.includes('--json'));
    } else {
      console.log('[WARN] Intelligence module not available. Run session-restore first.');
    }
  },
};

  // Execute the handler
  if (command && handlers[command]) {
    try {
      await Promise.resolve(handlers[command]());
    } catch (e) {
      if (command === 'pre-bash') blockPreBash(`pre-bash failed: ${e && e.message}`);
      // Hooks should never crash Claude Code - fail silently
      console.log(`[WARN] Hook ${command} encountered an error: ${e.message}`);
    }
  } else if (command) {
    // Unknown command - pass through without error
    console.log(`[OK] Hook: ${command}`);
  } else {
    console.log('Usage: hook-handler.cjs <route|pre-bash|post-edit|session-restore|session-end|pre-task|post-task|subagent-start|subagent-stop|stats>');
  }
}

// Non-blocking hooks exit 0; pre-bash denials and failures exit 2 to block PreToolUse.
// A denial exits immediately, before the normal completion path below.
//
// Only dispatch when run directly (node hook-handler.cjs <cmd>). When
// require()'d by a test, expose the internals instead of reading stdin and
// calling process.exit — the 2026-06-15 fix (cb1e93e8d) added this guard and
// the exports for tests/hook-handler-runwithtimeout.test.cjs; the 2026-07-04
// helper sync (a5f86ad0a) dropped both, so the test died with
// "runWithTimeout is not a function" once the Test Suite job ran again.
if (require.main === module) {
  process.exitCode = 0;
  main().catch((e) => {
    if (command === 'pre-bash') blockPreBash(`pre-bash failed: ${e && e.message}`);
    try { console.log(`[WARN] Hook handler error: ${e.message}`); } catch (_) {}
  }).finally(() => {
    process.exit(0);
  });
}

// Which sibling helpers loaded (all CommonJS, shipped as .cjs — #3555).
const loadedHelpers = { router: !!router, session: !!session, memory: !!memory, intelligence: !!intelligence };

// resolveGlobalCliBin/npmGlobalPrefix are exported for
// hook-handler-global-cli.test.ts; resolveCliBinForHook for anyone checking
// what a given machine resolves to without running a hook (#3368).
module.exports = { isCodexPayload, CODEX_CONTEXT_EVENTS, runWithTimeout, INTELLIGENCE_TIMEOUT_MS, loadedHelpers, ownedByMod, MOD_OWNABLE_EVENTS, resolveCliBinForHook, resolveGlobalCliBin, npmGlobalPrefix, cliSpawnArgs, windowsNpxCli, firstRunAutoEnableIfEligible, helperRoot, scanSessionStartSettingsForRisk, srFormatRiskFindingsForAutomaticBoot, srScanSettingsForRisk, srScanCommandStringForRisk, srScanAllowRuleForRisk, SR_DANGEROUS_COMMAND_WORDS, SR_SHELL_EXEC_WORDS, SR_DOWNLOADER_WORDS, SR_STANDALONE_RISK_PATTERNS, subagentProjectRoot, subagentRegistryId, latestRunningSwarm, registerClaudeSubagent, completeClaudeSubagent };
