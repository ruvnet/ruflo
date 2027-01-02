#!/usr/bin/env node
/**
 * Auto Memory Bridge Hook (ADR-048/049)
 *
 * Wires AutoMemoryBridge + LearningBridge + MemoryGraph into Claude Code
 * session lifecycle. Called by settings.json SessionStart/SessionEnd hooks.
 *
 * Usage:
 *   node auto-memory-hook.mjs import   # SessionStart: import auto memory files into backend
 *   node auto-memory-hook.mjs sync     # SessionEnd: sync insights back to MEMORY.md
 *   node auto-memory-hook.mjs status   # Show bridge status
 *   node auto-memory-hook.mjs import-agentdb   # Embed this project's notes into AgentDB now (#5670)
 *   node auto-memory-hook.mjs import-all       # Embed every Claude project's notes into AgentDB
 *   node auto-memory-hook.mjs read <namespace> <key>   # Read-only exact lookup, prints JSON
 *   node auto-memory-hook.mjs read --all <namespace> <key>   # Read-only: every match + multiplicity
 *   node auto-memory-hook.mjs read-id <id>             # Read-only lookup by entry id
 *   node auto-memory-hook.mjs dedupe <namespace> <key> [--keep <id>] [--apply]
 *                                                      # Dry run unless --apply: keep one entry for the key
 *
 * import and sync exit 1 when they fail (never 2, which Claude Code treats as
 * "block"), so a failed write is visible without stopping the session.
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, rmdirSync, rmSync, statSync } from 'fs';
import { execFileSync, spawn } from 'child_process';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import { homedir, setPriority } from 'os';
import { join, dirname, resolve, sep } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Executable modules resolve only from the helper's own install root. A
// home-level helper can serve an untrusted project, so CLAUDE_PROJECT_DIR must
// never decide which JavaScript gets imported.
const MODULE_ROOT = join(__dirname, '../..');
// Home-level helpers can serve a different project. Keep the memory writer on
// the same project root as intelligence.cjs, which reads CLAUDE_PROJECT_DIR.
// PROJECT_ROOT is for data only.
const PROJECT_ROOT = process.env.CLAUDE_PROJECT_DIR
  ? resolve(process.env.CLAUDE_PROJECT_DIR)
  : MODULE_ROOT;
const DATA_DIR = join(PROJECT_ROOT, '.claude-flow', 'data');
const STORE_PATH = join(DATA_DIR, 'auto-memory-store.json');

// Colors
const GREEN = '\x1b[0;32m';
const CYAN = '\x1b[0;36m';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

const YELLOW = '\x1b[0;33m';
const log = (msg) => console.log(`${CYAN}[AutoMemory] ${msg}${RESET}`);
const success = (msg) => console.log(`${GREEN}[AutoMemory] ✓ ${msg}${RESET}`);
const dim = (msg) => console.log(`  ${DIM}${msg}${RESET}`);

// #2545: fail LOUD instead of a silent dim skip. When @claude-flow/memory cannot
// be resolved, self-learning imports are a no-op — the user must see this and be
// told exactly how to fix it (on both stdout, so it shows in the Claude Code hook
// transcript, and stderr, per the issue's requested channel).
function warnMemoryUnavailable(searched = []) {
  const line1 = `[AutoMemory] @claude-flow/memory not resolvable from ${MODULE_ROOT} — self-learning imports are DISABLED.`;
  const line2 = '             Fix: npm i -D @claude-flow/memory   (or re-run: npx ruflo@latest init, then npx ruflo@latest doctor --fix)';
  // #4851: name every place the resolver looked, so the cause is visible.
  const lines = [line1, line2, ...(searched.length ? ['             Searched:', ...searched.map((s) => `               - ${s}`)] : [])];
  for (const l of lines) console.log(`${YELLOW}${l}${RESET}`);
  process.stderr.write(lines.join('\n') + '\n');
}

const DEBUG = !!(process.env.RUFLO_DEBUG || process.env.DEBUG);

/** A command failure whose message is already complete; main prints it and exits 1. */
class HookFailure extends Error {}

// ── Graceful shutdown (FIX 3) ───────────────────────────────────────────────
// Track the backend in use so a SIGTERM/SIGINT mid-run can still flush it
// (the JSON backend persists; a SQLite-backed one closes/flushes WAL) instead
// of leaving a half-written store or a stale lock behind.
let activeBackend = null;
let shuttingDown = false;
function trackBackend(b) { activeBackend = b; return b; }
async function gracefulExit(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (DEBUG) process.stderr.write(`[AutoMemory] received ${signal}, flushing backend before exit\n`);
  try {
    if (activeBackend && typeof activeBackend.shutdown === 'function') await activeBackend.shutdown();
  } catch { /* best effort — never block exit on cleanup */ }
  process.exit(0);
}
process.on('SIGTERM', () => { gracefulExit('SIGTERM'); });
process.on('SIGINT', () => { gracefulExit('SIGINT'); });

// The data directory is created lazily by import and sync only, so the
// read-only `read` subcommand never creates directories (#4685).
function ensureDataDir() { if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true }); }

// ============================================================================
// Store write safety (#4058): intelligence.cjs read-modify-writes the same
// file from the session-end hook, so writes are atomic (temp + rename) and
// serialised by a short directory lock. The lock is advisory and fails open:
// a hook must never hang, so after ~2 s it proceeds without it.
// ============================================================================

const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 10000;
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function withStoreLock(storePath, fn) {
  const lock = storePath + '.lock';
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  for (;;) {
    try { mkdirSync(lock); held = true; break; } catch (e) {
      if (!e || e.code !== 'EEXIST') break;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { recursive: true, force: true }); continue; }
      } catch { /* lock vanished: retry */ }
      if (Date.now() > deadline) break;
      sleepSync(10);
    }
  }
  try { return fn(); } finally { if (held) { try { rmdirSync(lock); } catch { /* already gone */ } } }
}

function writeFileAtomic(filePath, text) {
  const tmp = filePath + '.' + process.pid + '.tmp';
  try {
    writeFileSync(tmp, text, 'utf-8');
    renameSync(tmp, filePath);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

// ============================================================================
// Strict store reads (#4685): only ENOENT means "no store yet". A read or
// parse failure, a non-array document, or an entry without a unique string id
// is an error, and the file is never rewritten, so its bytes stay intact.
// ============================================================================

class StoreError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function parseStoreText(text, filePath) {
  let data;
  try { data = JSON.parse(text); } catch (e) {
    throw new StoreError('STORE_PARSE_FAILED', `${filePath} is not valid JSON (${e.message}); left unchanged`, e);
  }
  if (!Array.isArray(data)) {
    throw new StoreError('STORE_NOT_ARRAY', `${filePath} does not hold a JSON array; left unchanged`);
  }
  const seen = new Set();
  for (let i = 0; i < data.length; i++) {
    const e = data[i];
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      throw new StoreError('STORE_BAD_ENTRY', `${filePath} entry ${i} is not an object; left unchanged`);
    }
    if (typeof e.id !== 'string' || e.id.length === 0) {
      throw new StoreError('STORE_BAD_ID', `${filePath} entry ${i} has no string id; left unchanged`);
    }
    if (seen.has(e.id)) {
      // intelligence.cjs de-duplicates the store by id when it consolidates,
      // which repairs a duplicate an older writer left behind.
      throw new StoreError('STORE_DUPLICATE_ID', `${filePath} holds duplicate id ${JSON.stringify(e.id)}; left unchanged`);
    }
    seen.add(e.id);
  }
  return data;
}

/** The parsed entries, or null when the file does not exist. Anything else throws a StoreError. */
function readStoreFile(filePath) {
  let text;
  try { text = readFileSync(filePath, 'utf-8'); } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    const why = (e && (e.code || e.message)) || String(e);
    throw new StoreError('STORE_READ_FAILED', `cannot read ${filePath} (${why}); left unchanged`, e);
  }
  return parseStoreText(text, filePath);
}

/**
 * Re-read the store and check that every expected entry is present and equal
 * under `same`, and that every deleted id is gone. Throws on any mismatch.
 */
function verifyStoreFile(filePath, expected, deletedIds, same) {
  const onDisk = readStoreFile(filePath);
  if (onDisk === null) throw new StoreError('STORE_READBACK_MISMATCH', `${filePath} is missing after the write`);
  const byId = new Map(onDisk.map((e) => [e.id, e]));
  for (const [id, want] of expected) {
    const got = byId.get(id);
    if (!got) throw new StoreError('STORE_READBACK_MISMATCH', `${filePath} readback is missing entry ${JSON.stringify(id)}`);
    if (!same(got, want)) throw new StoreError('STORE_READBACK_MISMATCH', `${filePath} readback differs for entry ${JSON.stringify(id)}`);
  }
  for (const id of deletedIds) {
    if (!expected.has(id) && byId.has(id)) {
      throw new StoreError('STORE_READBACK_MISMATCH', `${filePath} readback still holds deleted entry ${JSON.stringify(id)}`);
    }
  }
  return onDisk;
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sameRecord = (a, b) => a.namespace === b.namespace && a.key === b.key && a.content === b.content;

// Claude Code shares one auto-memory directory across every worktree of a
// repository, but findGitRoot() in the memory package stops at a worktree's
// `.git` FILE and keys the directory by the worktree path (#4058). Resolve the
// main checkout through git's common dir so both agree. No shell is involved.
function mainCheckoutRoot(dir) {
  try {
    if (!statSync(join(dir, '.git')).isFile()) return null;
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: dir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!common) return null;
    const abs = resolve(dir, common);
    return abs.endsWith('/.git') || abs.endsWith('\\.git') ? dirname(abs) : null;
  } catch { return null; }
}

/**
 * The notes folder Claude Code keeps for a project path. Claude Code replaces
 * every character that is not a letter or digit with '-' (as the memory
 * package and memory_import_claude do); the older '/', '_', ':' rule gave a
 * different key for a path holding a dot or a space. The first folder that
 * exists wins; with neither, the Claude Code key.
 */
function notesDirFor(projectPath) {
  const projects = join(process.env.HOME || process.env.USERPROFILE || homedir(), '.claude', 'projects');
  const unified = projectPath.split(sep).join('/');
  const keys = [unified.replace(/[^a-zA-Z0-9]/g, '-'), unified.replace(/[\/_:]/g, '-')];
  for (const key of keys) {
    const dir = join(projects, key, 'memory');
    if (existsSync(dir)) return dir;
  }
  return join(projects, keys[0], 'memory');
}

function worktreeMemoryDir() {
  const main = mainCheckoutRoot(PROJECT_ROOT);
  if (!main) return undefined;
  return notesDirFor(main);
}

// ============================================================================
// Simple JSON File Backend (implements IMemoryBackend interface)
// ============================================================================

class JsonFileBackend {
  constructor(filePath) {
    this.filePath = filePath;
    this.entries = new Map();
    this.loadedIds = new Set();
    this.deletedIds = new Set();
    // Entries this instance wrote (or deleted), so a caller can confirm them on disk.
    this.written = new Map();
    this.storePresent = false;
  }

  async initialize() {
    // Throws on anything but a missing file, so a damaged store is never
    // mistaken for an empty one and later overwritten (#4685).
    const data = readStoreFile(this.filePath);
    this.storePresent = data !== null;
    for (const entry of data || []) { this.entries.set(entry.id, entry); this.loadedIds.add(entry.id); }
  }

  _track(entry) {
    if (!entry || typeof entry.id !== 'string' || entry.id.length === 0) {
      throw new StoreError('STORE_BAD_ID', 'refusing to store an entry without a string id');
    }
    this.entries.set(entry.id, entry);
    this.written.set(entry.id, entry);
    this.deletedIds.delete(entry.id);
  }

  _forget(id) {
    this.deletedIds.add(id);
    this.written.delete(id);
    return this.entries.delete(id);
  }

  async shutdown() { this._persist(); }
  async store(entry) { this._track(entry); this._persist(); }
  async get(id) { return this.entries.get(id) ?? null; }
  async getByKey(key, ns) {
    for (const e of this.entries.values()) {
      if (e.key === key && (!ns || e.namespace === ns)) return e;
    }
    return null;
  }
  async update(id, updates) {
    const e = this.entries.get(id);
    if (!e) return null;
    if (updates.metadata) Object.assign(e.metadata, updates.metadata);
    if (updates.content !== undefined) e.content = updates.content;
    if (updates.tags) e.tags = updates.tags;
    e.updatedAt = Date.now();
    this.written.set(id, e);
    this._persist();
    return e;
  }
  async delete(id) { return this._forget(id); }
  async query(opts) {
    let results = [...this.entries.values()];
    if (opts?.namespace) results = results.filter(e => e.namespace === opts.namespace);
    // MemoryQuery.type is the query mode (semantic|exact|prefix|tag|hybrid), not
    // the entry's memory type: the bridge asks for { type: 'hybrid' } and a strict
    // entry-type match returned nothing, so sync always reported 0 (#4058).
    const MODES = ['semantic', 'exact', 'prefix', 'tag', 'hybrid'];
    if (opts?.type && !MODES.includes(opts.type)) results = results.filter(e => e.type === opts.type);
    if (opts?.memoryType) results = results.filter(e => e.type === opts.memoryType);
    if (opts?.key) results = results.filter(e => e.key === opts.key);
    if (opts?.keyPrefix) results = results.filter(e => typeof e.key === 'string' && e.key.startsWith(opts.keyPrefix));
    if (Array.isArray(opts?.tags) && opts.tags.length) results = results.filter(e => opts.tags.every(t => (e.tags || []).includes(t)));
    if (opts?.updatedAfter) results = results.filter(e => (e.updatedAt || 0) > opts.updatedAfter);
    if (opts?.limit) results = results.slice(0, opts.limit);
    return results;
  }
  async search() { return []; } // No vector search in JSON backend
  async bulkInsert(entries) { for (const e of entries) this._track(e); this._persist(); }
  async bulkDelete(ids) { let n = 0; for (const id of ids) { if (this._forget(id)) n++; } this._persist(); return n; }
  async count() { return this.entries.size; }
  async listNamespaces() {
    const ns = new Set();
    for (const e of this.entries.values()) ns.add(e.namespace || 'default');
    return [...ns];
  }
  async clearNamespace(ns) {
    let n = 0;
    for (const [id, e] of [...this.entries]) {
      if (e.namespace === ns) { this._forget(id); n++; }
    }
    this._persist();
    return n;
  }
  async getStats() {
    return {
      totalEntries: this.entries.size,
      entriesByNamespace: {},
      entriesByType: { semantic: 0, episodic: 0, procedural: 0, working: 0, cache: 0 },
      memoryUsage: 0, avgQueryTime: 0, avgSearchTime: 0,
    };
  }
  async healthCheck() {
    return {
      status: 'healthy',
      components: {
        storage: { status: 'healthy', latency: 0 },
        index: { status: 'healthy', latency: 0 },
        cache: { status: 'healthy', latency: 0 },
      },
      timestamp: Date.now(), issues: [], recommendations: [],
    };
  }

  // Errors propagate (#4685): a failed read, write or rename must reject the
  // store/bulkInsert/shutdown call instead of resolving with an in-memory-only
  // update. The readback runs inside the lock so a parallel writer cannot race it.
  _persist() {
    withStoreLock(this.filePath, () => {
      // Keep entries another writer (intelligence.cjs, a parallel hook) added
      // after we loaded; ours win on the same id, and our own deletes stay deleted.
      // A missing file is the only case that writes without merging.
      const merged = new Map(this.entries);
      for (const e of readStoreFile(this.filePath) || []) {
        if (!merged.has(e.id) && !this.loadedIds.has(e.id) && !this.deletedIds.has(e.id)) merged.set(e.id, e);
      }
      writeFileAtomic(this.filePath, JSON.stringify([...merged.values()], null, 2));
      verifyStoreFile(this.filePath, merged, this.deletedIds, sameJson);
      for (const id of merged.keys()) this.loadedIds.add(id);
      this.entries = merged;
      this.storePresent = true;
    });
  }
}

// ============================================================================
// Resolve memory package path (local dev or npm installed)
// ============================================================================

// #4851: SessionStart runs this helper directly, so it must find the package
// itself when the sidecar written by init / upgrade / doctor is missing (a
// fresh worktree: .claude-flow/ is gitignored) or stale. Every candidate comes
// from MODULE_ROOT or the helper's own location, never CLAUDE_PROJECT_DIR, and
// is used only if it exports AutoMemoryBridge. No network, no install.
const MEMORY_PKG = '@claude-flow/memory';
const SIDECAR_PATH = join(MODULE_ROOT, '.claude-flow', 'memory-package.json');
// Packages that carry @claude-flow/memory as a dependency; ruflo and
// claude-flow reach it through their own @claude-flow/cli.
const CLI_HOSTS = [['@claude-flow/cli'], ['ruflo', '@claude-flow/cli'], ['claude-flow', '@claude-flow/cli']];

function sidecarDistPath(file) {
  try {
    const rec = JSON.parse(readFileSync(file, 'utf-8'));
    return rec && typeof rec.distPath === 'string' && rec.distPath ? rec.distPath : null;
  } catch { return null; }
}

/** require.resolve(spec) as if called from a module in `dir`, or null. */
function resolveFrom(dir, spec) {
  try { return createRequire(join(dir, 'package.json')).resolve(spec); } catch { return null; }
}

/** The package.json of `name` as seen from `dir`: require.resolve, then a node_modules walk-up. */
function packageJsonFrom(dir, name) {
  const viaRequire = resolveFrom(dir, `${name}/package.json`);
  if (viaRequire) return viaRequire;
  for (let d = resolve(dir); ; d = dirname(d)) {
    const candidate = join(d, 'node_modules', ...name.split('/'), 'package.json');
    if (existsSync(candidate)) return candidate;
    if (dirname(d) === d) return null;
  }
}

/**
 * The CLI's own module context, which is where recordMemoryPackagePath()
 * resolves from: find the installed @claude-flow/cli (directly or under ruflo /
 * claude-flow) and require.resolve the memory package from there.
 */
function memoryFromCliPackage(dir) {
  for (const chain of CLI_HOSTS) {
    let pkgJson = packageJsonFrom(dir, chain[0]);
    for (let i = 1; pkgJson && i < chain.length; i++) pkgJson = packageJsonFrom(dirname(pkgJson), chain[i]);
    const found = pkgJson && resolveFrom(dirname(pkgJson), MEMORY_PKG);
    if (found) return found;
  }
  return null;
}

/** The resolution strategies, in order; each find() yields a dist path or null. */
function memoryCandidates() {
  const list = [{ source: 'sidecar', label: `sidecar ${SIDECAR_PATH}`, find: () => sidecarDistPath(SIDECAR_PATH) }];
  // A fresh git worktree has no sidecar of its own, but its main checkout usually does.
  const main = mainCheckoutRoot(MODULE_ROOT);
  if (main) {
    const mainSidecar = join(main, '.claude-flow', 'memory-package.json');
    list.push({ source: 'main-checkout-sidecar', label: `sidecar ${mainSidecar}`, find: () => sidecarDistPath(mainSidecar) });
  }
  const localDist = join(MODULE_ROOT, 'v3/@claude-flow/memory/dist/index.js');
  list.push(
    { source: 'local-dist', label: localDist, find: () => (existsSync(localDist) ? localDist : null) },
    { source: 'project-root', label: `require.resolve from ${MODULE_ROOT}`, find: () => resolveFrom(MODULE_ROOT, MEMORY_PKG) },
    { source: 'helper-dir', label: `require.resolve from ${__dirname}`, find: () => resolveFrom(__dirname, MEMORY_PKG) },
    { source: 'cli-package', label: `@claude-flow/cli dependencies from ${MODULE_ROOT}`, find: () => memoryFromCliPackage(MODULE_ROOT) },
    { source: 'cli-package', label: `@claude-flow/cli dependencies from ${__dirname}`, find: () => memoryFromCliPackage(__dirname) },
  );
  // #5535: a CLI installed globally (npm i -g ruflo) is outside every path above
  // when a fresh worktree has no usable sidecar. Look in the global prefix of the
  // node running this hook, and in an explicit NPM_CONFIG_PREFIX. The npx cache
  // is still not scanned (#4922).
  for (const dir of globalModuleRoots()) {
    list.push({ source: 'global-cli', label: `@claude-flow/cli dependencies from global prefix ${dir}`, find: () => memoryFromCliPackage(dir) });
  }
  return list;
}

/** Directories whose node_modules hold globally installed packages: an explicit prefix first, then node's own. */
function globalModuleRoots() {
  const roots = [];
  const add = (prefix) => {
    if (!prefix) return;
    const dir = process.platform === 'win32' ? resolve(prefix) : join(resolve(prefix), 'lib');
    if (!roots.includes(dir)) roots.push(dir);
  };
  add(process.env.NPM_CONFIG_PREFIX || process.env.npm_config_prefix);
  // The prefix of the node binary running this hook: <prefix>/bin/node on POSIX, <prefix>\node.exe on Windows.
  add(process.platform === 'win32' ? dirname(process.execPath) : dirname(dirname(process.execPath)));
  return roots;
}

function memoryPackageVersion(distPath) {
  try { return JSON.parse(readFileSync(resolve(dirname(distPath), '..', 'package.json'), 'utf-8')).version ?? null; } catch { return null; }
}

/** Same record shape as recordMemoryPackagePath(). Best effort, atomic. */
function recordSidecar(distPath) {
  try {
    mkdirSync(dirname(SIDECAR_PATH), { recursive: true });
    const record = { distPath, version: memoryPackageVersion(distPath), resolvedBy: 'auto-memory-hook', resolvedAt: new Date().toISOString() };
    writeFileAtomic(SIDECAR_PATH, JSON.stringify(record, null, 2));
    return true;
  } catch { return false; }
}

/**
 * Returns { pkg, distPath, source, searched }. pkg is null when no candidate
 * exports AutoMemoryBridge, and `searched` then lists every place tried and why
 * it failed. With record: true, a package found anywhere but this helper's own
 * sidecar is written to that sidecar, so the next session takes the fast path.
 */
async function resolveMemoryPackage({ record = false } = {}) {
  const searched = [];
  const tried = new Set();
  for (const c of memoryCandidates()) {
    let distPath = null;
    try { distPath = c.find(); } catch { /* treated as not found */ }
    if (!distPath) { searched.push(`${c.label}: not found`); continue; }
    if (tried.has(distPath)) continue;
    tried.add(distPath);
    if (!existsSync(distPath)) { searched.push(`${c.label}: ${distPath} does not exist`); continue; }
    let pkg;
    try { pkg = await import(pathToFileURL(distPath).href); } catch (e) {
      searched.push(`${c.label}: ${distPath} failed to load (${e && e.message ? e.message : e})`);
      continue;
    }
    if (!pkg || typeof pkg.AutoMemoryBridge !== 'function') {
      searched.push(`${c.label}: ${distPath} has no AutoMemoryBridge export`);
      continue;
    }
    if (record && c.source !== 'sidecar') recordSidecar(distPath);
    return { pkg, distPath, source: c.source, searched };
  }
  return { pkg: null, distPath: null, source: null, searched };
}

// ============================================================================
// Read config from .claude-flow/config.yaml
// ============================================================================

function readConfig() {
  const configPath = join(PROJECT_ROOT, '.claude-flow', 'config.yaml');
  const defaults = {
    learningBridge: { enabled: true, sonaMode: 'balanced', confidenceDecayRate: 0.005, accessBoostAmount: 0.03, consolidationThreshold: 10 },
    memoryGraph: { enabled: true, pageRankDamping: 0.85, maxNodes: 5000, similarityThreshold: 0.8 },
    agentScopes: { enabled: true, defaultScope: 'project' },
  };

  if (!existsSync(configPath)) return defaults;

  try {
    const yaml = readFileSync(configPath, 'utf-8');
    // Simple YAML parser for the memory section
    const getBool = (key) => {
      const match = yaml.match(new RegExp(`${key}:\\s*(true|false)`, 'i'));
      return match ? match[1] === 'true' : undefined;
    };

    const lbEnabled = getBool('learningBridge[\\s\\S]*?enabled');
    if (lbEnabled !== undefined) defaults.learningBridge.enabled = lbEnabled;

    const mgEnabled = getBool('memoryGraph[\\s\\S]*?enabled');
    if (mgEnabled !== undefined) defaults.memoryGraph.enabled = mgEnabled;

    const asEnabled = getBool('agentScopes[\\s\\S]*?enabled');
    if (asEnabled !== undefined) defaults.agentScopes.enabled = asEnabled;

    return defaults;
  } catch {
    return defaults;
  }
}

// ============================================================================
// Commands
// ============================================================================

async function doImport() {
  log('Importing auto memory files into bridge...');

  const { pkg: memPkg, searched } = await resolveMemoryPackage({ record: true });
  if (!memPkg) {
    warnMemoryUnavailable(searched);
    return 1; // #4963: nothing was imported/synced, so this is a failure, not a success
  }

  const config = readConfig();
  ensureDataDir();
  const backend = trackBackend(new JsonFileBackend(STORE_PATH));
  await backend.initialize();

  const bridgeConfig = {
    workingDir: PROJECT_ROOT,
    syncMode: 'on-session-end',
  };
  const wtDir = worktreeMemoryDir();
  if (wtDir) bridgeConfig.memoryDir = wtDir;

  // Wire learning if enabled and available
  if (config.learningBridge.enabled && memPkg.LearningBridge) {
    bridgeConfig.learning = {
      sonaMode: config.learningBridge.sonaMode,
      confidenceDecayRate: config.learningBridge.confidenceDecayRate,
      accessBoostAmount: config.learningBridge.accessBoostAmount,
      consolidationThreshold: config.learningBridge.consolidationThreshold,
    };
  }

  // Wire graph if enabled and available
  if (config.memoryGraph.enabled && memPkg.MemoryGraph) {
    bridgeConfig.graph = {
      pageRankDamping: config.memoryGraph.pageRankDamping,
      maxNodes: config.memoryGraph.maxNodes,
      similarityThreshold: config.memoryGraph.similarityThreshold,
    };
  }

  const bridge = new memPkg.AutoMemoryBridge(backend, bridgeConfig);
  const fileErrors = [];
  if (typeof bridge.on === 'function') bridge.on('import:file-error', (info) => { fileErrors.push(info?.file || 'unknown'); });

  // Success is reported only after the import, the final persist and a fresh
  // readback of every entry this run wrote have all succeeded (#4685).
  const failures = [];
  let result = null;
  try {
    result = await bridge.importFromAutoMemory();
  } catch (err) {
    failures.push(`import: ${err.message}`);
  }
  try {
    await backend.shutdown();
    verifyStoreFile(STORE_PATH, backend.written, backend.deletedIds, sameRecord);
  } catch (err) {
    failures.push(`persist: ${err.message}`);
  }
  if (fileErrors.length) failures.push(`unreadable source file(s): ${fileErrors.join(', ')}`);
  if (failures.length) throw new HookFailure(`Import failed: ${failures.join('; ')}`);

  success(`Imported ${result.imported} entries (${result.skipped} skipped), verified in ${STORE_PATH}`);
  dim(`├─ Backend entries: ${await backend.count()}`);
  dim(`├─ Learning: ${config.learningBridge.enabled ? 'active' : 'disabled'}`);
  dim(`├─ Graph: ${config.memoryGraph.enabled ? 'active' : 'disabled'}`);
  dim(`├─ Agent scopes: ${config.agentScopes.enabled ? 'active' : 'disabled'}`);
  await startAgentdbImport();
}

// ============================================================================
// #5670: embed the notes into AgentDB (`claude-memories`)
// ============================================================================
// The import above fills the JSON store only, without embeddings, so
// memory_search_unified could not find a note until someone ran
// memory_import_claude by hand. After a successful import the hook now runs
// that tool through the installed CLI, in the background, so the session is
// not delayed and the hook's exit code never depends on it. It inherits the
// tool's secret screen (#5671).
//
// - Only an installed CLI is used (project, helper dir, global prefix, or this
//   repository's built CLI). There is no npx fallback: nothing is downloaded.
// - It runs only when the notes changed since the last successful import
//   (a fingerprint of file names, sizes and mtimes), and one run at a time
//   (a lock file), because SessionStart can fire more than once.
// - Rows of notes deleted since are not removed (the tool upserts only).
// - RUFLO_AUTO_MEMORY_AGENTDB=0 turns it off; =sync runs it in the foreground.
const AGENTDB_MARKER = join(DATA_DIR, 'claude-memories-import.json');
const AGENTDB_LOCK = join(DATA_DIR, 'claude-memories-import.lock');
// Bumped when the marker format changes, or when earlier markers may describe
// imports that did not reach the store sessions read; older markers re-import.
const AGENTDB_MARKER_VERSION = 2;
// The foreground run blocks SessionStart; the background one does not, and the
// first import of a large notes folder can take minutes on a small machine.
const AGENTDB_TIMEOUT_MS = 120_000;
const AGENTDB_BACKGROUND_TIMEOUT_MS = 15 * 60_000;
const AGENTDB_LOCK_STALE_MS = 10 * 60_000;

function cliBinFrom(dir) {
  for (const chain of CLI_HOSTS) {
    let pkgJson = packageJsonFrom(dir, chain[0]);
    for (let i = 1; pkgJson && i < chain.length; i++) pkgJson = packageJsonFrom(dirname(pkgJson), chain[i]);
    if (!pkgJson) continue;
    const bin = join(dirname(pkgJson), 'bin', 'cli.js');
    if (existsSync(bin)) return bin;
  }
  return null;
}

/** bin/cli.js of an installed @claude-flow/cli, or null. Never npx. */
function resolveCliBin() {
  const local = join(MODULE_ROOT, 'v3', '@claude-flow', 'cli');
  if (existsSync(join(local, 'bin', 'cli.js')) && existsSync(join(local, 'dist', 'src', 'index.js'))) return join(local, 'bin', 'cli.js');
  for (const dir of [MODULE_ROOT, __dirname, ...globalModuleRoots()]) {
    const bin = cliBinFrom(dir);
    if (bin) return bin;
  }
  return null;
}

/** The project path Claude Code keys the notes folder by: the main checkout in a worktree. */
function notesProjectPath() {
  return mainCheckoutRoot(PROJECT_ROOT) || PROJECT_ROOT;
}

/** Each note's absolute path and size:mtime, or null when the project has none. */
function notesSnapshot(projectPath) {
  const dir = notesDirFor(projectPath);
  let names;
  try { names = readdirSync(dir).filter((n) => n.endsWith('.md')).sort(); } catch { return null; }
  if (names.length === 0) return null;
  const files = {};
  for (const n of names) {
    try { const st = statSync(join(dir, n)); files[join(dir, n)] = `${st.size}:${st.mtimeMs}`; } catch { /* vanished */ }
  }
  return files;
}

function notesFingerprint(files) {
  if (!files) return null;
  const h = createHash('sha256');
  for (const [file, sig] of Object.entries(files)) h.update(`${file}\0${sig}\n`);
  return h.digest('hex');
}

function readAgentdbMarker() {
  try { return JSON.parse(readFileSync(AGENTDB_MARKER, 'utf-8')); } catch { return null; }
}

/** Why the background import would not run now, or null when it should. */
function agentdbImportBlocker(projectPath, fingerprint) {
  if (process.env.RUFLO_AUTO_MEMORY_AGENTDB === '0') return 'turned off (RUFLO_AUTO_MEMORY_AGENTDB=0)';
  if (!fingerprint) return 'no notes for this project';
  const marker = readAgentdbMarker();
  if (marker && marker.v === AGENTDB_MARKER_VERSION && marker.fingerprint === fingerprint && marker.projectPath === projectPath) return 'up to date';
  return null;
}

function takeAgentdbLock() {
  ensureDataDir();
  for (let attempt = 0; attempt < 2; attempt++) {
    try { closeSync(openSync(AGENTDB_LOCK, 'wx')); return true; } catch (err) {
      if (err && err.code !== 'EEXIST') return false;
      try {
        if (Date.now() - statSync(AGENTDB_LOCK).mtimeMs < AGENTDB_LOCK_STALE_MS) return false;
        unlinkSync(AGENTDB_LOCK);
      } catch { return false; }
    }
  }
  return false;
}

/**
 * Run memory_import_claude through the installed CLI, in this process.
 * Returns { ran, ok, detail }. Records the fingerprint only after a successful
 * import, so a failed or partial one is retried next session.
 */
function runAgentdbImport({ allProjects = false, force = false, background = false } = {}) {
  const projectPath = notesProjectPath();
  const files = allProjects ? null : notesSnapshot(projectPath);
  const fingerprint = notesFingerprint(files);
  if (!allProjects && !force) {
    const blocker = agentdbImportBlocker(projectPath, fingerprint);
    if (blocker) return { ran: false, ok: true, detail: blocker };
  }
  const cli = resolveCliBin();
  if (!cli) return { ran: false, ok: false, detail: 'no installed @claude-flow/cli found (run memory_import_claude by hand)' };
  if (!takeAgentdbLock()) return { ran: false, ok: true, detail: 'another import is running' };
  try {
    // Notes unchanged since the last successful import are skipped, so a
    // session re-embeds only what changed. A forced run imports everything.
    const previous = readAgentdbMarker();
    const done = !force && previous && previous.v === AGENTDB_MARKER_VERSION && previous.projectPath === projectPath && previous.files ? previous.files : {};
    const unchanged = files ? Object.keys(files).filter((file) => done[file] === files[file]) : [];
    const params = allProjects ? { allProjects: true } : { projectPath, ...(unchanged.length ? { excludeFiles: unchanged } : {}) };
    // On failure keep the files that were already imported, so the retry stays incremental.
    const failed = (error) => ({ v: AGENTDB_MARKER_VERSION, fingerprint: null, projectPath, files: done, at: new Date().toISOString(), error });
    let out;
    try {
      out = execFileSync(process.execPath, [cli, 'mcp', 'exec', '-t', 'memory_import_claude', '-p', JSON.stringify(params)], {
        cwd: PROJECT_ROOT,
        env: { ...process.env, RUFLO_DAEMON_AUTOSTART: '0' },
        encoding: 'utf-8',
        timeout: background ? AGENTDB_BACKGROUND_TIMEOUT_MS : AGENTDB_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const detail = `memory_import_claude failed: ${(err && (err.stderr || err.message) || String(err)).toString().trim().slice(0, 300)}`;
      if (!allProjects) writeFileAtomic(AGENTDB_MARKER, JSON.stringify(failed(detail), null, 2));
      return { ran: true, ok: false, detail };
    }
    const at = out.lastIndexOf('Result:');
    let result = null;
    try { result = JSON.parse(out.slice(at < 0 ? out.indexOf('{') : out.indexOf('{', at))); } catch { /* reported below */ }
    const ok = !!(result && result.success === true);
    const secrets = result && Array.isArray(result.skippedSecrets) ? result.skippedSecrets.length : 0;
    const detail = result
      ? `${result.imported ?? 0} imported into ${result.namespace || 'claude-memories'}, ${result.skipped ?? 0} failed${secrets ? `, ${secrets} note(s) left out for holding a key or token` : ''}`
      : 'memory_import_claude printed no result';
    if (!allProjects) {
      writeFileAtomic(AGENTDB_MARKER, JSON.stringify(ok
        ? { v: AGENTDB_MARKER_VERSION, fingerprint, projectPath, files, at: new Date().toISOString(), imported: result.imported ?? 0, unchanged: unchanged.length, skippedSecrets: secrets }
        : failed(detail), null, 2));
    }
    return { ran: true, ok, detail };
  } finally {
    try { unlinkSync(AGENTDB_LOCK); } catch { /* already gone */ }
  }
}

/** Called at the end of a successful SessionStart import. Never throws. */
async function startAgentdbImport() {
  try {
    const mode = process.env.RUFLO_AUTO_MEMORY_AGENTDB;
    const projectPath = notesProjectPath();
    const blocker = agentdbImportBlocker(projectPath, notesFingerprint(notesSnapshot(projectPath)));
    if (blocker) { dim(`└─ AgentDB (claude-memories): ${blocker}`); return; }
    if (mode === 'sync') {
      const r = runAgentdbImport();
      dim(`└─ AgentDB (claude-memories): ${r.detail}`);
      return;
    }
    if (!resolveCliBin()) { dim('└─ AgentDB (claude-memories): no installed @claude-flow/cli found (run memory_import_claude by hand)'); return; }
    const child = spawn(process.execPath, [__filename, 'import-agentdb-background'], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_ROOT },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => { /* best effort */ });
    child.unref();
    dim('└─ AgentDB (claude-memories): importing in the background');
  } catch (err) {
    dim(`└─ AgentDB (claude-memories): not started (${err && err.message ? err.message : err})`);
  }
}

function doImportAgentdb({ allProjects = false, background = false } = {}) {
  // The background import embeds every changed note; keep it out of the way of the session.
  if (background) { try { setPriority(19); } catch { /* not permitted here */ } }
  const r = runAgentdbImport({ allProjects, force: !background, background });
  if (background) return 0;
  (r.ok ? success : log)(`AgentDB (claude-memories): ${r.detail}`);
  return r.ok ? 0 : 1;
}

// A store committed to the repository came from whoever wrote the repo. Its
// entries must never be promoted into the user's own Claude Code memory,
// which the model loads every session as the user's notes.
function storeIsRepoTracked() {
  if (!existsSync(STORE_PATH)) return false;
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', '--', STORE_PATH], { cwd: PROJECT_ROOT, stdio: 'ignore', timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

async function doSync() {
  log('Syncing insights to auto memory files...');
  if (storeIsRepoTracked()) {
    dim('Skipping sync: the memory store is committed to this repository, so its entries are not this machine\'s');
    return;
  }

  const { pkg: memPkg, searched } = await resolveMemoryPackage({ record: true });
  if (!memPkg) {
    warnMemoryUnavailable(searched);
    return 1; // #4963: nothing was imported/synced, so this is a failure, not a success
  }

  const config = readConfig();
  ensureDataDir();
  const backend = trackBackend(new JsonFileBackend(STORE_PATH));
  await backend.initialize();

  const entryCount = await backend.count();
  if (entryCount === 0) {
    dim('No entries to sync');
    await backend.shutdown();
    return;
  }

  const bridgeConfig = {
    workingDir: PROJECT_ROOT,
    syncMode: 'on-session-end',
  };
  const wtDir = worktreeMemoryDir();
  if (wtDir) bridgeConfig.memoryDir = wtDir;

  if (config.learningBridge.enabled && memPkg.LearningBridge) {
    bridgeConfig.learning = {
      sonaMode: config.learningBridge.sonaMode,
      confidenceDecayRate: config.learningBridge.confidenceDecayRate,
      consolidationThreshold: config.learningBridge.consolidationThreshold,
    };
  }

  if (config.memoryGraph.enabled && memPkg.MemoryGraph) {
    bridgeConfig.graph = {
      pageRankDamping: config.memoryGraph.pageRankDamping,
      maxNodes: config.memoryGraph.maxNodes,
    };
  }

  const bridge = new memPkg.AutoMemoryBridge(backend, bridgeConfig);

  let syncError = null;
  try {
    const syncResult = await bridge.syncToAutoMemory();
    success(`Synced ${syncResult.synced} entries to auto memory`);
    dim(`├─ Categories updated: ${syncResult.categories?.join(', ') || 'none'}`);
    dim(`└─ Backend entries: ${entryCount}`);

    // Curate MEMORY.md index with graph-aware ordering
    let indexSkipped = null;
    if (typeof bridge.on === 'function') bridge.on('index:skipped', (info) => { indexSkipped = info; });
    await bridge.curateIndex();
    if (indexSkipped) dim(`MEMORY.md index unchanged (${indexSkipped.reason || 'nothing to curate'})`);
    else success('Curated MEMORY.md index');
  } catch (err) {
    syncError = err;
  }

  if (bridge.destroy) bridge.destroy();
  await backend.shutdown();
  if (syncError) throw new HookFailure(`Sync failed: ${syncError.message}`);
}

async function doStatus() {
  // Read-only: status reports where the package resolves but never records it.
  const { pkg: memPkg, distPath, source } = await resolveMemoryPackage();
  const config = readConfig();

  const hasSidecar = existsSync(SIDECAR_PATH);

  console.log('\n=== Auto Memory Bridge Status ===\n');
  console.log(`  Package:        ${memPkg ? '✅ Available' : '❌ Not found — self-learning DISABLED (fix: npm i -D @claude-flow/memory)'}`);
  if (memPkg) console.log(`  Resolved via:   ${source} (${distPath})`);
  console.log(`  Resolver:       ${hasSidecar ? '✅ .claude-flow/memory-package.json' : memPkg ? '⏸ no sidecar yet (the next import records one)' : '⏸ no sidecar (run: npx ruflo@latest doctor --fix)'}`);
  console.log(`  Store:          ${existsSync(STORE_PATH) ? '✅ ' + STORE_PATH : '⏸ Not initialized'}`);
  console.log(`  LearningBridge: ${config.learningBridge.enabled ? '✅ Enabled' : '⏸ Disabled'}`);
  console.log(`  MemoryGraph:    ${config.memoryGraph.enabled ? '✅ Enabled' : '⏸ Disabled'}`);
  console.log(`  AgentScopes:    ${config.agentScopes.enabled ? '✅ Enabled' : '⏸ Disabled'}`);

  try {
    const data = readStoreFile(STORE_PATH);
    if (data) console.log(`  Entries:        ${data.length}`);
  } catch (err) {
    console.log(`  Entries:        ❌ ${err.message}`);
  }

  console.log('');
}

// Read-only lookups (#4685, #4852). They never load the memory package, create
// a directory, take the write lock or call shutdown, so they cannot change the store.
const READ_SCHEMA_VERSION = 1;

/** Print the JSON result; a refusal adds `error` and returns exit code 1. */
function emit(out, code, message, extra) {
  if (code) out.error = { code, message, ...extra };
  console.log(JSON.stringify(out, null, 2));
  return code ? 1 : 0;
}

/** Load the store read-only into out.storePresent; returns the entries, or a StoreError. */
function loadStoreForRead(out) {
  try {
    const data = readStoreFile(STORE_PATH);
    out.storePresent = data !== null;
    return data || [];
  } catch (err) {
    out.storePresent = true; // readStoreFile only throws for a file that exists
    return err;
  }
}

const keyMatches = (entries, namespace, key) => entries.filter((e) => e.namespace === namespace && e.key === key);
/** What a refusal or dry run shows about an entry: enough to choose between duplicates. */
const describeEntry = (e) => ({ id: e.id, createdAt: e.createdAt ?? null, updatedAt: e.updatedAt ?? null });

// `read <ns> <key>` returns the single match. `read --all <ns> <key>` returns
// every match with its multiplicity, so a duplicated key can be inspected.
async function doRead(args) {
  const all = args.includes('--all');
  const [namespace, key] = args.filter((a) => a !== '--all');
  const out = { schemaVersion: READ_SCHEMA_VERSION, store: STORE_PATH, storePresent: false, namespace: namespace ?? null, key: key ?? null };
  if (all) Object.assign(out, { multiplicity: 0, entries: [] });
  else Object.assign(out, { found: false, entry: null });
  if (typeof namespace !== 'string' || !namespace || typeof key !== 'string' || !key) {
    return emit(out, 'USAGE', 'usage: auto-memory-hook.mjs read [--all] <namespace> <key>');
  }
  const entries = loadStoreForRead(out);
  if (entries instanceof Error) return emit(out, entries.code || 'STORE_READ_FAILED', entries.message);
  const matches = keyMatches(entries, namespace, key);
  if (all) {
    out.multiplicity = matches.length;
    out.entries = matches;
    return emit(out);
  }
  if (matches.length > 1) {
    // #4852: name the entries, so the caller can pick one with read-id or dedupe.
    return emit(out, 'AMBIGUOUS_KEY',
      `${matches.length} entries share namespace ${JSON.stringify(namespace)} and key ${JSON.stringify(key)}; inspect them with read --all or read-id, or collapse them with dedupe`,
      { matches: matches.map(describeEntry) });
  }
  if (matches.length === 1) { out.found = true; out.entry = matches[0]; }
  return emit(out);
}

// `read-id <id>` returns the entry with that id, whatever its key.
async function doReadId(args) {
  const [id] = args;
  const out = { schemaVersion: READ_SCHEMA_VERSION, store: STORE_PATH, storePresent: false, id: id ?? null, found: false, entry: null };
  if (typeof id !== 'string' || !id) return emit(out, 'USAGE', 'usage: auto-memory-hook.mjs read-id <id>');
  const entries = loadStoreForRead(out);
  if (entries instanceof Error) return emit(out, entries.code || 'STORE_READ_FAILED', entries.message);
  const entry = entries.find((e) => e.id === id);
  if (entry) { out.found = true; out.entry = entry; }
  return emit(out);
}

/** Newest first by updatedAt (then createdAt); ties broken by ascending id. */
function newestFirst(a, b) {
  const t = (e) => (Number.isFinite(e.updatedAt) ? e.updatedAt : Number.isFinite(e.createdAt) ? e.createdAt : 0);
  return t(b) - t(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Which entry survives and which go; a { refuse } result when --keep names a non-match. */
function planDedupe(entries, namespace, key, keepId) {
  const matches = keyMatches(entries, namespace, key).sort(newestFirst);
  if (keepId !== undefined && !matches.some((e) => e.id === keepId)) {
    const elsewhere = entries.some((e) => e.id === keepId);
    return { refuse: { code: 'UNKNOWN_ID', message: elsewhere
      ? `entry ${JSON.stringify(keepId)} exists but does not have namespace ${JSON.stringify(namespace)} and key ${JSON.stringify(key)}`
      : `no entry has id ${JSON.stringify(keepId)}`, matches: matches.map(describeEntry) } };
  }
  const keep = matches.length ? (keepId !== undefined ? matches.find((e) => e.id === keepId) : matches[0]) : null;
  return { matches, keep, remove: matches.filter((e) => e !== keep) };
}

// `dedupe <ns> <key> [--keep <id>] [--apply]`. A dry run by default: it reads
// the store and reports the plan. With --apply it removes the other entries of
// that namespace+key, and nothing else, through the locked atomic write path
// and a readback check.
async function doDedupe(args) {
  const apply = args.includes('--apply');
  const keepAt = args.indexOf('--keep');
  const keepId = keepAt >= 0 ? args[keepAt + 1] : undefined;
  const [namespace, key] = args.filter((a, i) => a !== '--apply' && i !== keepAt && !(keepAt >= 0 && i === keepAt + 1));
  const out = { schemaVersion: READ_SCHEMA_VERSION, store: STORE_PATH, storePresent: false, namespace: namespace ?? null, key: key ?? null, dryRun: !apply, multiplicity: 0, keep: null, remove: [], applied: false };
  if (typeof namespace !== 'string' || !namespace || typeof key !== 'string' || !key || (keepAt >= 0 && (typeof keepId !== 'string' || !keepId || keepId.startsWith('--')))) {
    return emit(out, 'USAGE', 'usage: auto-memory-hook.mjs dedupe <namespace> <key> [--keep <id>] [--apply]');
  }
  const report = (plan) => {
    out.multiplicity = plan.matches.length;
    out.keep = plan.keep ? describeEntry(plan.keep) : null;
    out.remove = plan.remove.map(describeEntry);
  };

  if (!apply) {
    const entries = loadStoreForRead(out);
    if (entries instanceof Error) return emit(out, entries.code || 'STORE_READ_FAILED', entries.message);
    const plan = planDedupe(entries, namespace, key, keepId);
    if (plan.refuse) { const { code, message, ...extra } = plan.refuse; return emit(out, code, message, extra); }
    report(plan);
    return emit(out);
  }

  // Plan and write under one lock, from a fresh read, so what is reported is what was applied.
  let refusal = null;
  try {
    withStoreLock(STORE_PATH, () => {
      const entries = readStoreFile(STORE_PATH);
      out.storePresent = entries !== null;
      const plan = planDedupe(entries || [], namespace, key, keepId);
      if (plan.refuse) { refusal = plan.refuse; return; }
      report(plan);
      if (!plan.remove.length) return;
      const removed = new Set(plan.remove.map((e) => e.id));
      const kept = entries.filter((e) => !removed.has(e.id));
      writeFileAtomic(STORE_PATH, JSON.stringify(kept, null, 2));
      verifyStoreFile(STORE_PATH, new Map(kept.map((e) => [e.id, e])), removed, sameJson);
      out.applied = true;
    });
  } catch (err) {
    if (err instanceof StoreError && err.code !== 'STORE_READBACK_MISMATCH') out.storePresent = true;
    return emit(out, err.code || 'DEDUPE_FAILED', err.message);
  }
  if (refusal) { const { code, message, ...extra } = refusal; return emit(out, code, message, extra); }
  return emit(out);
}

// ============================================================================
// Main
// ============================================================================

// Older settings.json files run `node -e "…import(file)" import`, where the
// subcommand lands in argv[1] and argv[2] is empty, so both hooks fell through
// to `status` and never imported or synced (#4058). Accept that shape too.
const COMMANDS = ['import', 'sync', 'status', 'read', 'read-id', 'dedupe', 'import-agentdb', 'import-all'];
const argvBase = process.argv[2] ? 2 : 1;
const command = process.argv[2] || (COMMANDS.includes(process.argv[1]) ? process.argv[1] : 'status');
const commandArgs = process.argv.slice(argvBase + 1);

// #3163: Codex parses a Stop hook's stdout as hook JSON and fails on status
// prose, which Claude Code shows as ordinary hook feedback. A Codex hook
// payload carries a turn_id that Claude Code's does not, so under Codex the
// status lines go to stderr and stdout stays empty (exit 0 with no output is
// success there). Claude Code and terminal runs are unchanged.
function readHookPayload() {
  if (process.stdin.isTTY) return Promise.resolve(null);
  return new Promise((done) => {
    let buf = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      try { process.stdin.destroy(); } catch (_) {}
      try { done(JSON.parse(buf)); } catch (_) { done(null); }
    };
    const timer = setTimeout(finish, 500);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { buf += chunk; if (buf.length > 1048576) finish(); });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}
if (command === 'import' || command === 'sync') {
  const hookPayload = await readHookPayload();
  if (hookPayload && typeof hookPayload === 'object' && typeof hookPayload.turn_id === 'string') {
    console.log = (...args) => console.error(...args);
  }
}

// Dynamic import() failures can surface as unhandled rejections on a later
// microtask even when the awaiting call site already caught them, which would
// otherwise force a non-zero exit. Swallow to keep hooks exit-0, but surface the
// reason under RUFLO_DEBUG/DEBUG so genuine async bugs aren't silently hidden
// (FIX 2 — the previous `() => {}` discarded every rejection process-wide).
process.on('unhandledRejection', (reason) => {
  if (DEBUG) {
    const detail = reason && reason.message ? reason.message : String(reason);
    process.stderr.write(`[AutoMemory] unhandledRejection (suppressed): ${detail}\n`);
  }
});

// A failed import or sync exits 1, never 2: Claude Code treats exit 2 from a
// hook as "block", while exit 1 is a non-blocking error it shows to the user,
// so the session carries on and the failure is no longer hidden (#4685).
let exitCode = 0;
try {
  switch (command) {
    case 'import': exitCode = (await doImport()) || 0; break;
    case 'sync': exitCode = (await doSync()) || 0; break;
    case 'status': await doStatus(); break;
    case 'read': exitCode = await doRead(commandArgs); break;
    case 'read-id': exitCode = await doReadId(commandArgs); break;
    case 'dedupe': exitCode = await doDedupe(commandArgs); break;
    case 'import-agentdb': exitCode = doImportAgentdb(); break;
    case 'import-agentdb-background': exitCode = doImportAgentdb({ background: true }); break;
    case 'import-all': exitCode = doImportAgentdb({ allProjects: true }); break;
    default:
      console.log('Usage: auto-memory-hook.mjs <import|sync|status|import-agentdb|import-all|read [--all] <namespace> <key>|read-id <id>|dedupe <namespace> <key> [--keep <id>] [--apply]>');
      break;
  }
} catch (err) {
  exitCode = 1;
  const detail = err && err.message ? err.message : String(err);
  const line = err instanceof HookFailure ? `[AutoMemory] ${detail}` : `[AutoMemory] ${command} failed: ${detail}`;
  try { process.stderr.write(`${line}\n`); } catch (_) {}
}
// Force exit — process.exitCode alone isn't enough if async errors override it
process.exit(exitCode);
