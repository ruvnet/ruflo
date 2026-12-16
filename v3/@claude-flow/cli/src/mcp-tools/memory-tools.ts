/**
 * Memory MCP Tools for CLI - V3 with sql.js/HNSW Backend
 *
 * UPGRADED: Now uses the advanced sql.js + HNSW backend for:
 * - 150x-12,500x faster semantic search
 * - Vector embeddings with cosine similarity
 * - Persistent SQLite storage (WASM)
 * - Backward compatible with legacy JSON storage (auto-migrates)
 *
 * @module v3/cli/mcp-tools/memory-tools
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { containedReadPath, containedWritePath, dbPathError, isLocalCliCall, mayReplaceWithExport } from './path-containment.js';

/** A file memory_export wrote (any ruflo-memory-export schema version). */
const isMemoryExport = (parsed: unknown): boolean =>
  !!parsed && typeof parsed === 'object'
  && typeof (parsed as { schema?: unknown }).schema === 'string'
  && ((parsed as { schema: string }).schema).startsWith('ruflo-memory-export/');
import { execFileSync } from 'node:child_process';
import { createHash } from 'crypto';
import { getProjectCwd, type MCPTool } from './types.js';
import { validateIdentifier } from './validate-input.js';
import { DEFAULT_SEARCH_THRESHOLD, nearMisses } from '../memory/search-defaults.js';
import { compileExclusionPatterns, MAX_EXCLUDE_PATTERNS, MAX_EXCLUDE_PATTERN_LENGTH } from './glob-exclusions.js';
import { readImportFile } from './import-limits.js';
import { PERIOD, periodSeconds } from '../cost/budget-file.js';

// Legacy JSON store interface (for migration)
interface LegacyMemoryEntry {
  key: string;
  value: unknown;
  metadata?: Record<string, unknown>;
  storedAt: string;
  accessCount: number;
  lastAccessed: string;
}

interface LegacyMemoryStore {
  entries: Record<string, LegacyMemoryEntry>;
  version: string;
}

// #1604: Align with memory-initializer.ts — single source of truth is .swarm/memory.db
const MEMORY_DIR = '.swarm';
const LEGACY_MEMORY_FILE = 'store.json';
const LEGACY_MEMORY_DIR = '.claude-flow/memory';

/**
 * #3196: allow an MCP caller to select the same explicit store the CLI accepts
 * via `--path`. No path means the existing MCP default is unchanged; this is
 * deliberately not an implicit `CLAUDE_FLOW_DB_PATH` override because the
 * native/encrypted CLI store and the AgentDB sibling are separate backends.
 */
/**
 * Resolve an explicit `dbPath`. MCP callers may only name a SQLite database
 * file, so the memory tools cannot be aimed at and overwrite an unrelated file;
 * the local CLI (`--path`) keeps operator-chosen paths as-is.
 */
function resolveDbPathOption(inputDbPath: unknown, context?: unknown): string | undefined {
  if (typeof inputDbPath !== 'string' || inputDbPath.trim().length === 0) return undefined;
  const dbPath = resolve(inputDbPath);
  if (!isLocalCliCall(context)) {
    const error = dbPathError(dbPath);
    if (error) throw new Error(error);
  }
  return dbPath;
}
const MIGRATION_MARKER = '.migrated-to-sqlite';

function getMemoryDir(): string {
  return resolve(MEMORY_DIR);
}

function getLegacyPath(): string {
  return resolve(join(MEMORY_DIR, LEGACY_MEMORY_FILE));
}

function getMigrationMarkerPath(): string {
  return resolve(join(MEMORY_DIR, MIGRATION_MARKER));
}

function ensureMemoryDir(): void {
  const dir = getMemoryDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

// D-2: Input bounds for memory parameters
const MAX_KEY_LENGTH = 1024;
const MAX_VALUE_SIZE = 1024 * 1024; // 1MB
const MAX_QUERY_LENGTH = 4096;

// #1425 — single source of truth for the dangerous-character set rejected by
// validateMemoryInput. Imported by sanitizeMemoryKey so write-side sanitization
// and read-side rejection can never drift apart (the symmetry bug behind #1884).
const DANGEROUS_KEY_CHARS = /[;&|`$(){}[\]<>!#\\\0]|\.\.[/\\]/g;
export const DANGEROUS_KEY_PATTERN = /[;&|`$(){}[\]<>!#\\\0]|\.\.[/\\]/;

/**
 * #3570: the one key rule for every memory write path (MCP store, CLI store,
 * import). Plain `/` stays legal (`probe/x`); traversal and shell metacharacters
 * do not. Returns the error message, or null when the key is acceptable.
 */
export function memoryKeyError(key: string): string | null {
  return DANGEROUS_KEY_PATTERN.test(key) ? 'Key contains disallowed characters' : null;
}

function validateMemoryInput(key?: string, value?: string, query?: string, namespace?: string): void {
  if (key && key.length > MAX_KEY_LENGTH) {
    throw new Error(`Key exceeds maximum length of ${MAX_KEY_LENGTH} characters`);
  }
  if (value && value.length > MAX_VALUE_SIZE) {
    throw new Error(`Value exceeds maximum size of ${MAX_VALUE_SIZE} bytes`);
  }
  if (query && query.length > MAX_QUERY_LENGTH) {
    throw new Error(`Query exceeds maximum length of ${MAX_QUERY_LENGTH} characters`);
  }
  // Reject path traversal and shell metacharacters in keys/namespaces (#1425)
  const keyError = key ? memoryKeyError(key) : null;
  if (keyError) throw new Error(keyError);
  if (namespace && DANGEROUS_KEY_PATTERN.test(namespace)) {
    throw new Error('Namespace contains disallowed characters');
  }
}

// ===== #1227: AgentMemoryScope wiring =====
//
// @claude-flow/memory's agent-memory-scope.ts defines the three scopes
// ('project' | 'local' | 'user') and keys each scope by agent name, sanitized
// to [a-zA-Z0-9_-]. It has no namespace scheme — only a directory layout. In
// the CLI's single SQLite store a scope is therefore a NAMESPACE PREFIX:
//
//   agent-memory:<scope>:<agentId>:<namespace>
//
// The agent id is required with a scope (the package's AgentScopedConfig
// requires agentName) and must already match the package's sanitizer class,
// so an accepted id names the same agent in both. It is rejected, not
// sanitized, so two different ids can never collapse into one partition.
// Without a scope nothing is prefixed: existing namespaces are untouched.

export const MEMORY_SCOPES = ['project', 'local', 'user'] as const;
export type MemoryScope = typeof MEMORY_SCOPES[number];
export const SCOPED_NAMESPACE_PREFIX = 'agent-memory';
/** The character class @claude-flow/memory's resolveAgentMemoryDir keeps. */
const SCOPE_AGENT_ID_RE = /^[a-zA-Z0-9_-]+$/;

export type ScopedNamespace =
  | { ok: true; namespace: string; scope?: MemoryScope; agentId?: string }
  | { ok: false; error: string };

/**
 * Resolve the namespace a memory operation actually reads or writes.
 * `scope`/`agentId` absent → `namespace` unchanged. Otherwise both are
 * validated and the result is the prefixed form, itself run through the
 * namespace validator so the stored namespace stays exportable and purgeable.
 */
export function resolveScopedNamespace(opts: { scope?: unknown; agentId?: unknown; namespace: string }): ScopedNamespace {
  const { scope, agentId, namespace } = opts;
  const scopeGiven = scope !== undefined && scope !== null && scope !== '';
  const agentGiven = agentId !== undefined && agentId !== null && agentId !== '';
  if (!scopeGiven) {
    if (agentGiven) return { ok: false, error: 'agentId requires scope (project, local or user)' };
    return { ok: true, namespace };
  }
  if (typeof scope !== 'string' || !(MEMORY_SCOPES as readonly string[]).includes(scope)) {
    return { ok: false, error: `scope must be one of: ${MEMORY_SCOPES.join(', ')}` };
  }
  if (!agentGiven) return { ok: false, error: 'scope requires agentId (the agent whose memory partition to use)' };
  const vAgent = validateIdentifier(agentId, 'agentId');
  if (!vAgent.valid) return { ok: false, error: vAgent.error ?? 'agentId is invalid' };
  if (!SCOPE_AGENT_ID_RE.test(agentId as string)) {
    return { ok: false, error: 'agentId may contain only letters, digits, _ and - (the agent-memory directory name rule)' };
  }
  const effective = `${SCOPED_NAMESPACE_PREFIX}:${scope}:${agentId as string}:${namespace}`;
  const vNs = validateIdentifier(effective, 'namespace');
  if (!vNs.valid) {
    return { ok: false, error: `${vNs.error} (scoped namespace "${effective}" includes the ${effective.length - namespace.length}-character scope prefix)` };
  }
  return { ok: true, namespace: effective, scope: scope as MemoryScope, agentId: agentId as string };
}

/** Inverse of resolveScopedNamespace; null for an unscoped namespace. */
export function parseScopedNamespace(stored: string): { scope: MemoryScope; agentId: string; namespace: string } | null {
  const parts = stored.split(':');
  if (parts.length < 4 || parts[0] !== SCOPED_NAMESPACE_PREFIX) return null;
  const [, scope, agentId] = parts;
  if (!(MEMORY_SCOPES as readonly string[]).includes(scope) || !SCOPE_AGENT_ID_RE.test(agentId)) return null;
  const namespace = parts.slice(3).join(':');
  if (!namespace) return null;
  return { scope: scope as MemoryScope, agentId, namespace };
}

/** Schema fragment shared by memory_store / memory_retrieve / memory_search. */
const SCOPE_SCHEMA_PROPERTIES = {
  scope: {
    type: 'string',
    enum: [...MEMORY_SCOPES],
    description: 'AgentMemoryScope (#1227): project (shared), local (this machine) or user (this user). Requires agentId. Partitions the store by prefixing the namespace as agent-memory:<scope>:<agentId>:<namespace>; omit for the unscoped namespace exactly as before.',
  },
  agentId: {
    type: 'string',
    description: 'Agent whose scoped memory to use; letters, digits, _ and - only. Required with scope, rejected without it.',
  },
} as const;

/**
 * #3374 — presence check for a schema-`required` string parameter.
 *
 * `validateMemoryInput` above is a bounds-and-charset validator: every branch
 * is truthiness-guarded, so an omitted parameter passes it silently. Nothing
 * else enforces `inputSchema.required` for these tools, so without this an
 * omitted `query` travelled down to `generateHashEmbedding`'s
 * `text.toLowerCase()` and came back as an unrelated TypeError.
 */
const MISSING_REQUIRED_PARAM = 'MISSING_REQUIRED_PARAM' as const;

function missingRequiredString(
  input: Record<string, unknown>,
  param: string,
  tool: string,
): { error: string; code: typeof MISSING_REQUIRED_PARAM } | null {
  const v = input[param];
  if (typeof v === 'string' && v.length > 0) return null;
  const got = v === undefined ? 'it was omitted' : v === '' ? 'it was an empty string' : `got ${v === null ? 'null' : typeof v}`;
  return {
    error: `${tool}: required parameter "${param}" must be a non-empty string (${got})`,
    code: MISSING_REQUIRED_PARAM,
  };
}

// #1884 — sanitize a key produced from arbitrary input (markdown headings,
// frontmatter names, file names) so it survives validateMemoryInput on the
// read/delete path. Replaces every dangerous char with `_`. Truncates to
// MAX_KEY_LENGTH so the bound check in validateMemoryInput also passes.
// Keep this in sync with DANGEROUS_KEY_PATTERN — they share DANGEROUS_KEY_CHARS.
function sanitizeMemoryKey(key: string): string {
  const safe = key.replace(DANGEROUS_KEY_CHARS, '_');
  return safe.length > MAX_KEY_LENGTH ? safe.slice(0, MAX_KEY_LENGTH) : safe;
}

// #1883 — resolve the Claude-Code project memory directory for the *current*
// project. Claude Code hashes the project path differently per host OS, and
// our previous logic only POSIX-slash-replaced cwd, which breaks for:
//   - WSL bridges where cwd is `/mnt/<drive>/...` but Claude Code is on Windows
//   - paths containing spaces (Claude Code replaces spaces with dashes)
//   - any leading slash on POSIX (Claude Code strips it)
// Strategy: try several candidate hashes and return the first one with a
// memory dir that exists. An explicit `projectPathOverride` short-circuits
// the heuristics for callers that know the canonical project path.
function resolveProjectMemoryDir(claudeProjectsDir: string, projectPathOverride?: string): { memDir: string; projectHash: string } | null {
  const candidates = new Set<string>();
  const sources: string[] = [];

  if (projectPathOverride && projectPathOverride.length > 0) {
    sources.push(projectPathOverride);
  } else {
    const project = getProjectCwd();
    sources.push(project);
    // Claude Code shares auto-memory across linked Git worktrees under the
    // main checkout's project slug. Preserve the direct-path match first,
    // then try the common Git directory's parent. Explicit overrides above
    // remain authoritative, and non-Git projects need no Git dependency.
    try {
      const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
        cwd: project,
        encoding: 'utf-8',
        timeout: 1000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (basename(commonDir) === '.git') sources.push(dirname(resolve(project, commonDir)));
    } catch { /* Git unavailable or not a repository: use the project path */ }
  }

  for (const source of sources) {
    // Candidate 1: legacy POSIX hash — what shipped before #1883
    candidates.add(source.replace(/\//g, '-'));

    // Candidate 2: WSL `/mnt/<drive>/...` translated to Claude-Code Windows hash
    // e.g. `/mnt/c/Users/x/Project Name` → `C--Users-x-Project-Name`
    const wsl = source.match(/^\/mnt\/([a-z])(\/.*)?$/i);
    if (wsl) {
      const drive = wsl[1].toUpperCase();
      const rest = (wsl[2] ?? '').replace(/\//g, '-').replace(/ /g, '-');
      candidates.add(`${drive}-${rest}`);
    }

    // Candidate 3: POSIX hash with leading dash stripped (Claude Code on macOS/Linux)
    const stripped = source.replace(/\//g, '-').replace(/^-+/, '');
    candidates.add(stripped);

    // Candidate 4: spaces replaced with dashes (Claude Code's space rule)
    candidates.add(source.replace(/\//g, '-').replace(/ /g, '-'));

    // Candidate 5 (#1939): native Win32 path on a Win32 Claude Code install.
    // `C:\Users\tobia\OneDrive\Desktop\Claude Stuff` →
    // `C--Users-tobia-OneDrive-Desktop-Claude-Stuff`. Claude Code's on-disk
    // slug replaces drive-colon AND backslashes AND whitespace with `-`.
    // The earlier candidates only handled forward slashes, so a Win32+Win32
    // setup never matched.
    if (/^[A-Za-z]:[\\/]/.test(source)) {
      candidates.add(source.replace(/[:\\/]/g, '-').replace(/\s+/g, '-'));
    }

    // Candidate 6: Claude Code's own rule, which replaces every character
    // other than [A-Za-z0-9] with `-` (the cost tracker's
    // _encode-project-path.mjs does the same, #4366). The candidates above
    // keep `_`, `.` and the like, so `/work/my_app` never found its folder
    // `-work-my-app`. A WSL path is also tried in its Windows form.
    candidates.add(source.replace(/[^a-zA-Z0-9]/g, '-'));
    if (wsl) candidates.add(`${wsl[1].toUpperCase()}:${wsl[2] ?? ''}`.replace(/[^a-zA-Z0-9]/g, '-'));
  }

  for (const projectHash of candidates) {
    const memDir = join(claudeProjectsDir, projectHash, 'memory');
    if (existsSync(memDir)) return { memDir, projectHash };
  }
  return null;
}

/**
 * Check if legacy JSON store exists in old .claude-flow/memory/ location
 */
function hasLegacyStore(): boolean {
  const legacyPath = resolve(join(LEGACY_MEMORY_DIR, LEGACY_MEMORY_FILE));
  const migrationMarker = resolve(join(LEGACY_MEMORY_DIR, MIGRATION_MARKER));
  return existsSync(legacyPath) && !existsSync(migrationMarker);
}

/**
 * Load legacy JSON store for migration
 */
function loadLegacyStore(): LegacyMemoryStore | null {
  try {
    const legacyPath = resolve(join(LEGACY_MEMORY_DIR, LEGACY_MEMORY_FILE));
    if (existsSync(legacyPath)) {
      const data = readFileSync(legacyPath, 'utf-8');
      return JSON.parse(data);
    }
  } catch {
    // Return null on error
  }
  return null;
}

/**
 * Mark migration as complete
 */
function markMigrationComplete(counts?: { migrated: number; kept?: number; total: number }): void {
  const legacyDir = resolve(LEGACY_MEMORY_DIR);
  if (!existsSync(legacyDir)) mkdirSync(legacyDir, { recursive: true });
  writeFileSync(resolve(join(LEGACY_MEMORY_DIR, MIGRATION_MARKER)), JSON.stringify({
    migratedAt: new Date().toISOString(),
    version: '3.0.0',
    ...(counts ?? {}),
  }), 'utf-8');
}

interface MigrationOutcome {
  migrated: number;
  /** Keys already in the store; the existing row is kept, not overwritten. */
  kept: number;
  total: number;
  failures: Array<{ key: string; error: string }>;
}
/** What the last migration in this process did, for memory_migrate to report. */
let lastMigration: MigrationOutcome | null = null;
/**
 * Set when an automatic migration left failures. ensureInitialized runs on
 * every tool call; without this a store that refuses writes (an open native
 * WAL connection) would re-embed the whole legacy store each time.
 * memory_migrate clears it to retry on request.
 */
let autoMigrationFailed = false;

/** Epoch ms from an export field: a number, a numeric string or an ISO date; else null. */
function epochMs(value: unknown): number | null {
  const n = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value)
      : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** storeEntry's strict insert refuses a key that already exists (sql.js and bridge wording). */
function isExistingKeyError(error: string | undefined): boolean {
  return !!error && /already exists|UNIQUE constraint/i.test(error);
}

/**
 * Lazy-load memory initializer functions to avoid circular deps
 */
async function getMemoryFunctions() {
  const {
    storeEntry,
    searchEntries,
    listEntries,
    getEntry,
    deleteEntry,
    initializeMemoryDatabase,
    checkMemoryInitialization,
  } = await import('../memory/memory-initializer.js');

  return {
    storeEntry,
    searchEntries,
    listEntries,
    getEntry,
    deleteEntry,
    initializeMemoryDatabase,
    checkMemoryInitialization,
  };
}

/**
 * Path of the CLI's own store (.swarm/memory.db or CLAUDE_FLOW_DB_PATH), or
 * undefined when the memory module cannot say (#4148). Never throws.
 */
async function resolveCliStorePath(): Promise<string | undefined> {
  try {
    const mod = await import('../memory/memory-initializer.js');
    return typeof mod.resolveDbPath === 'function' ? mod.resolveDbPath() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * #2922: every `backend:` field in this file's tool responses used to be the
 * hardcoded literal `'sql.js + HNSW'` regardless of which search path was
 * actually active — most of the time that's the bridge doing a brute-force
 * cosine scan, not HNSW. This reports the real algorithm via the same
 * capability probe `getHNSWStatus()` already exposes.
 */
async function describeBackend(): Promise<string> {
  try {
    const { getHNSWStatus } = await import('../memory/memory-initializer.js');
    const status = getHNSWStatus();
    if (status.algorithm !== 'hnsw') return 'sqlite (bridge, brute-force cosine)';

    // #3228: with the native bridge gated off (the Windows default since
    // 3.38.12), memory tools silently fall back to the sql.js store rather
    // than the AgentDB corpus the bridge would have opened. A bare
    // "sql.js + HNSW" hides that substitution — an upgrade can change which
    // file receives writes while store/retrieve smoke tests still pass,
    // because both operations use the same unintended file. Name the gate.
    try {
      const { shouldDisableNativeBridge, getBridgeFailureReason } = await import(
        '../memory/memory-bridge.js'
      );
      if (shouldDisableNativeBridge()) {
        const reason = getBridgeFailureReason();
        return `sql.js + HNSW (native bridge disabled${reason ? `: ${reason}` : ''})`;
      }
    } catch {
      // bridge module unavailable — the plain sql.js label is already accurate
    }
    return 'sql.js + HNSW';
  } catch {
    return 'sqlite';
  }
}

/** #3311: one page per round trip, so a store larger than one page is
 * counted rather than silently cut off at the old hardcoded 100000. */
const MEMORY_STATS_PAGE = 10000;

/** #3311: a hard stop so a `total` that never agrees with the rows returned
 * cannot spin forever. Reaching it is reported as a truncated count, not as
 * a complete one. */
const MEMORY_STATS_MAX_PAGES = 200;

/** The shape one page of `listEntries` comes back in, generic over the row
 * type so paging does not widen or narrow what the caller already has. */
type ListPage<E> = {
  success: boolean;
  entries: E[];
  total: number;
  error?: string;
};

/**
 * Page through the store and return every row, or the first failure.
 *
 * The old call asked for `limit: 100000` in one shot and read only
 * `entries`/`total` off the result — so a bigger store had its namespace
 * breakdown and embedding coverage computed from a prefix, and a listing
 * that reported `success: false` was read as an empty one.
 */
async function collectAllEntries<E>(
  listEntries: (options: { limit?: number; offset?: number; dbPath?: string }) => Promise<ListPage<E>>,
  dbPath?: string,
): Promise<ListPage<E>> {
  const entries: E[] = [];
  let total = 0;

  for (let page = 0; page < MEMORY_STATS_MAX_PAGES; page++) {
    const result = await listEntries({ limit: MEMORY_STATS_PAGE, offset: entries.length, dbPath });
    if (!result.success) {
      return { success: false, entries, total: result.total ?? total, error: result.error };
    }
    total = result.total;
    entries.push(...result.entries);
    if (result.entries.length === 0 || entries.length >= total) break;
  }

  return { success: true, entries, total };
}

/** #3311: unavailable is its own answer. The zeros this replaces were
 * indistinguishable from a store that really is empty. */
function memoryStatsUnavailable(error: string): {
  initialized: null;
  available: false;
  error: string;
} {
  return { initialized: null, available: false, error };
}

/**
 * Version and feature labels from the initialization probe.
 *
 * Metadata only. The probe reads a whole-image snapshot that cannot see live
 * WAL frames, so it is allowed to fail without that meaning the store is
 * missing — which is exactly the conflation #3311 reports.
 */
async function readMemoryStatusLabels(dbPath?: string): Promise<{
  version?: string;
  features?: { vectorEmbeddings: boolean; patternLearning: boolean; temporalDecay: boolean };
}> {
  try {
    const { checkMemoryInitialization } = await getMemoryFunctions();
    const status = await checkMemoryInitialization(dbPath);
    return { version: status.version, features: status.features };
  } catch {
    return {};
  }
}

/**
 * Ensure memory database is initialized and migrate legacy data if needed.
 * #1606: Wrapped in try/catch to prevent process-level crashes that kill
 * the stdio MCP transport on Windows/Codex.
 */
async function ensureInitialized(dbPath?: string): Promise<void> {
  try {
    const { initializeMemoryDatabase, checkMemoryInitialization, storeEntry } = await getMemoryFunctions();

    // Check if already initialized
    const status = await checkMemoryInitialization(dbPath);
    if (!status.initialized) {
      await initializeMemoryDatabase({ force: false, verbose: false, dbPath });
    }

    // Migrate legacy JSON data if exists (from old .claude-flow/memory/ location)
    // A custom import target must not consume the one-time migration marker
    // for the project's normal memory store.
    if (hasLegacyStore() && !autoMigrationFailed) {
      const { resolveDbPath } = await import('../memory/memory-initializer.js');
      if (!dbPath || dbPath === resolveDbPath()) {
        const legacyStore = loadLegacyStore();
        if (legacyStore && Object.keys(legacyStore.entries).length > 0) {
          console.error('[MCP Memory] Migrating legacy JSON store to sql.js...');
          const total = Object.keys(legacyStore.entries).length;
          let migrated = 0;
          let kept = 0;
          const failures: MigrationOutcome['failures'] = [];

          // storeEntry reports a refused write as { success: false } rather than
          // throwing; counting the call alone recorded a migration that moved
          // nothing and wrote the marker, so it was never retried.
          for (const [key, entry] of Object.entries(legacyStore.entries)) {
            try {
              const value = typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value);
              const result = await storeEntry({
                key,
                value,
                namespace: 'default',
                generateEmbeddingFlag: true,
                dbPath,
              });
              if (result?.success) migrated++;
              else if (isExistingKeyError(result?.error)) kept++;
              else failures.push({ key, error: result?.error || 'Memory write was rejected' });
            } catch (e) {
              failures.push({ key, error: e instanceof Error ? e.message : String(e) });
            }
          }

          lastMigration = { migrated, kept, total, failures };
          console.error(`[MCP Memory] Migrated ${migrated}/${total} entries`
            + (kept ? `, ${kept} already present` : '') + (failures.length ? `, ${failures.length} failed` : ''));
          // Only a complete migration consumes the one-time marker; the legacy
          // store stays put either way, so a failed run can be retried.
          if (failures.length === 0) markMigrationComplete({ migrated, kept, total });
          else autoMigrationFailed = true;
        }
      }
    }
  } catch (error) {
    console.error('[MCP Memory] Initialization failed:', error instanceof Error ? error.message : error);
  }
}

export const memoryTools: MCPTool[] = [
  {
    name: 'memory_store',
    description: 'Persistent key-value store with vector embedding — survives across sessions and is searchable by meaning, not just by file path. Use when native Write is wrong because the data is not a file (e.g. a learned pattern, a decision, a budget config) AND you need to recall it later by semantic query, not by path. Defaults to namespace="default". Upsert semantics: writing an existing key updates it (matching the CLI `memory store` default); pass `upsert: false` to force strict-insert instead.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Memory key (unique within namespace)' },
        value: { description: 'Value to store (string or object)' },
        namespace: { type: 'string', description: 'Namespace for organization (default: "default")' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags for filtering',
        },
        metadata: {
          type: 'object',
          description: 'Optional JSON object stored with the entry (e.g. { confidence: 0.9 }, which AutoMemoryBridge reads for sync eligibility). Replaces any existing metadata on upsert.',
        },
        ttl: { type: 'number', description: 'Time-to-live in seconds (optional)' },
        upsert: { type: 'boolean', description: 'Update existing key instead of failing (default: true, matching CLI `memory store`; set false for strict-insert). #2775 parity.' },
        provenance_type: {
          type: 'string',
          enum: ['user_claim', 'agent_output', 'system_observation', 'tool_result', 'unknown'],
          description: 'ADR-323: who/what produced this value, so shared-namespace retrieval can filter by trust level instead of conflating a user\'s stated claim with an agent\'s own output. Default: "unknown".',
        },
        dbPath: { type: 'string', description: 'Explicit SQLite store to read/write; omit to use the MCP default (the native/AgentDB sibling).' },
        ...SCOPE_SCHEMA_PROPERTIES,
      },
      required: ['key', 'value'],
    },
    handler: async (input, context) => {
      const missingKey = missingRequiredString(input, 'key', 'memory_store');
      if (missingKey) {
        return { success: false, key: input.key, stored: false, hasEmbedding: false, ...missingKey };
      }

      const dbPath = resolveDbPathOption(input.dbPath, context);
      if (!dbPath) await ensureInitialized();
      const { storeEntry } = await getMemoryFunctions();

      const key = input.key as string;
      // #1227: with scope + agentId the write lands in the scoped namespace.
      const scoped = resolveScopedNamespace({ scope: input.scope, agentId: input.agentId, namespace: (input.namespace as string) || 'default' });
      if (!scoped.ok) {
        return { success: false, key, stored: false, hasEmbedding: false, error: scoped.error };
      }
      const namespace = scoped.namespace;
      const scopeInfo = scoped.scope ? { scope: scoped.scope, agentId: scoped.agentId } : {};
      const rawValue = input.value;
      const value = typeof rawValue === 'string' ? rawValue : (rawValue !== undefined ? JSON.stringify(rawValue) : '');
      const tags = (input.tags as string[]) || [];
      const ttl = input.ttl as number | undefined;
      // #2775 parity with CLI: default true; only explicit `upsert: false` opts out.
      const upsert = input.upsert !== false;
      // ADR-323: leave undefined when omitted so storeEntry's own default
      // ('unknown') applies uniformly across the CLI, MCP tool, and other callers.
      const provenanceType = input.provenance_type as string | undefined;
      // #1426: metadata must be a plain JSON object; reject arrays, null and scalars.
      const rawMetadata = input.metadata;
      if (rawMetadata !== undefined && (typeof rawMetadata !== 'object' || rawMetadata === null || Array.isArray(rawMetadata))) {
        return {
          success: false,
          key,
          stored: false,
          hasEmbedding: false,
          error: 'metadata must be a JSON object',
        };
      }
      const metadata = rawMetadata as Record<string, unknown> | undefined;

      if (!value) {
        return {
          success: false,
          key,
          stored: false,
          hasEmbedding: false,
          error: 'Value is required and cannot be empty',
        };
      }

      validateMemoryInput(key, value, undefined, namespace);
      // #3570: a namespace written here must be exportable and purgeable, so it
      // passes the same validator export and purge use.
      const vNs = validateIdentifier(namespace, 'namespace');
      if (!vNs.valid) throw new Error(vNs.error);

      const startTime = performance.now();

      try {
        const result = await storeEntry({
          key,
          value,
          namespace,
          generateEmbeddingFlag: true,
          tags,
          metadata,
          ttl,
          upsert,
          provenanceType,
          dbPath,
        });

        const duration = performance.now() - startTime;

        return {
          success: result.success,
          key,
          namespace,
          ...scopeInfo,
          stored: result.success,
          storedAt: new Date().toISOString(),
          hasEmbedding: !!result.embedding,
          embeddingDimensions: result.embedding?.dimensions || null,
          provenanceType: provenanceType || 'unknown',
          backend: await describeBackend(),
          storeTime: `${duration.toFixed(2)}ms`,
          error: result.error,
          // #3325: why hasEmbedding is false, when the bridge could not embed.
          ...(result.embeddingError ? { embeddingError: result.embeddingError } : {}),
        };
      } catch (error) {
        return {
          success: false,
          key,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  },
  {
    name: 'memory_retrieve',
    description: 'Read back a value previously stored via memory_store, by exact (namespace, key) — lossless, includes metadata. Use when native Read is wrong because the value is not a file (it lives in the .swarm/memory.db SQLite store) AND you know the exact key. For semantic lookup by meaning, use memory_search.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Memory key' },
        namespace: { type: 'string', description: 'Namespace (default: "default")' },
        dbPath: { type: 'string', description: 'Explicit SQLite store to read/write; omit to use the MCP default (the native/AgentDB sibling).' },
        ...SCOPE_SCHEMA_PROPERTIES,
      },
      required: ['key'],
    },
    handler: async (input, context) => {
      const missingKey = missingRequiredString(input, 'key', 'memory_retrieve');
      if (missingKey) {
        return { key: input.key, namespace: input.namespace, value: null, found: false, ...missingKey };
      }

      const dbPath = resolveDbPathOption(input.dbPath, context);
      if (!dbPath) await ensureInitialized();
      const { getEntry } = await getMemoryFunctions();

      const key = input.key as string;
      // #1227: a scoped read only ever sees its own scope's namespace.
      const scoped = resolveScopedNamespace({ scope: input.scope, agentId: input.agentId, namespace: (input.namespace as string) || 'default' });
      if (!scoped.ok) {
        return { key, namespace: input.namespace, value: null, found: false, error: scoped.error };
      }
      const namespace = scoped.namespace;
      const scopeInfo = scoped.scope ? { scope: scoped.scope, agentId: scoped.agentId } : {};

      validateMemoryInput(key, undefined, undefined, namespace);

      try {
        const result = await getEntry({ key, namespace, dbPath });

        if (result.found && result.entry) {
          // Try to parse JSON value
          let value: unknown = result.entry.content;
          try {
            value = JSON.parse(result.entry.content);
          } catch {
            // Keep as string
          }

          return {
            key,
            namespace,
            ...scopeInfo,
            value,
            tags: result.entry.tags,
            storedAt: result.entry.createdAt,
            updatedAt: result.entry.updatedAt,
            accessCount: result.entry.accessCount,
            hasEmbedding: result.entry.hasEmbedding,
            found: true,
            backend: await describeBackend(),
          };
        }

        // getEntry reports a refused read (e.g. an open native WAL connection)
        // as { success: false } — not "the key does not exist".
        return {
          key,
          namespace,
          ...scopeInfo,
          value: null,
          found: false,
          ...(result.success === false ? { error: result.error || 'Memory read failed' } : {}),
        };
      } catch (error) {
        return {
          key,
          namespace,
          value: null,
          found: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  },
  {
    name: 'memory_search',
    description: 'Find stored memories by meaning (vector similarity), not by literal text — finds "JWT auth pattern" when you query "token-based login flow". Use when native Grep is wrong because Grep matches characters and you need to find conceptually-related entries across past sessions. Returns top-k with similarity: raw retrieval relevance, which may include lexical scoring and is not guaranteed to be cosine similarity. With smart=true, similarity is the highest raw score across query variants; rankingScore is the composite relevance score used by the ranking pipeline, not cosine similarity, probability, or confidence. Diversity can change result order.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (semantic similarity)' },
        namespace: { type: 'string', description: 'Namespace to search (default: all namespaces — omit to search across every namespace)' },
        limit: { type: 'number', description: 'Maximum results (default: 10)' },
        threshold: { type: 'number', description: 'Minimum raw retrieval relevance 0-1 for candidate admission, applied per query before SmartRetrieval ranking; not a floor on rankingScore (default: 0.2; calibrated for the bundled embedding model, pass 0 to see every match)' },
        smart: { type: 'boolean', description: 'Enable SmartRetrieval — query expansion, RRF fusion, recency boost, MMR diversity; preserves raw similarity and adds rankingScore (default: false)' },
        provenance_filter: {
          type: 'array',
          items: { type: 'string', enum: ['user_claim', 'agent_output', 'system_observation', 'tool_result', 'unknown'] },
          description: 'ADR-323: restrict results to these provenance types (e.g. exclude user_claim when fact-checking). Omit for no filtering. Enforced for standard and SmartRetrieval searches.',
        },
        dbPath: { type: 'string', description: 'Explicit SQLite store to read/write; omit to use the MCP default (the native/AgentDB sibling).' },
        scope: {
          ...SCOPE_SCHEMA_PROPERTIES.scope,
          description: SCOPE_SCHEMA_PROPERTIES.scope.description + ' With scope, an omitted namespace means "default" inside that scope (not every namespace), and only that scope is searched. Without scope, an omitted namespace still searches every namespace, scoped ones included.',
        },
        agentId: SCOPE_SCHEMA_PROPERTIES.agentId,
      },
      required: ['query'],
    },
    handler: async (input, context) => {
      const missingQuery = missingRequiredString(input, 'query', 'memory_search');
      if (missingQuery) {
        return { query: input.query, results: [], total: 0, ...missingQuery };
      }

      const dbPath = resolveDbPathOption(input.dbPath, context);
      if (!dbPath) await ensureInitialized();
      const { searchEntries } = await getMemoryFunctions();

      const query = input.query as string;
      const provenanceFilter = input.provenance_filter as string[] | undefined;
      // #2646 (3rd occurrence of #1123/#1131 shape): do NOT coerce an omitted
      // namespace to the literal string 'default' here. Both searchEntries()
      // and bridgeSearchEntries() already resolve an omitted/undefined
      // namespace to 'all' (fan out across every namespace) — but 'default'
      // is truthy, so passing it defeats that fallback and silently scopes
      // the search to a namespace that is usually empty. Leave namespace
      // undefined when not provided so the underlying `|| 'all'` fallback
      // in the search layer actually fires.
      //
      // #1227: with a scope the namespace is resolved (an omitted one becomes
      // that scope's "default"); without one it stays undefined → 'all'.
      let namespace = input.namespace as string | undefined;
      let scopeInfo: { scope?: MemoryScope; agentId?: string } = {};
      if (input.scope !== undefined || input.agentId !== undefined) {
        const scoped = resolveScopedNamespace({ scope: input.scope, agentId: input.agentId, namespace: namespace || 'default' });
        if (!scoped.ok) {
          return { query, results: [], total: 0, error: scoped.error };
        }
        if (scoped.scope) {
          namespace = scoped.namespace;
          scopeInfo = { scope: scoped.scope, agentId: scoped.agentId };
        }
      }
      const limit = (input.limit as number) ?? 10;
      const threshold = (input.threshold as number) ?? DEFAULT_SEARCH_THRESHOLD;
      const thresholdWasDefault = input.threshold === undefined || input.threshold === null;

      validateMemoryInput(undefined, undefined, query, namespace);

      const startTime = performance.now();

      try {
        // #1846: feature-detect smartSearch on the resolved memory package.
        // The export landed in @claude-flow/memory@>3.0.0-alpha.14 — older
        // installs pin to a build that exposes search/store/retrieve but
        // not smartSearch. Throwing `is not a function` is hostile; instead
        // detect at runtime and gracefully fall through to plain semantic
        // search with an explicit fallback note.
        let smartFallbackReason: string | undefined;
        if (input.smart) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          let memMod: any;
          try {
            memMod = await import('@claude-flow/memory');
          } catch (err) {
            smartFallbackReason = `@claude-flow/memory failed to load: ${(err as Error).message}`;
          }
          const smartSearch = memMod && typeof memMod.smartSearch === 'function'
            ? memMod.smartSearch
            : undefined;

          if (smartSearch) {
            // SmartRetrieval pipeline (ADR-090)
            const rawSearch = async (req: { query: string; namespace?: string; limit?: number; threshold?: number }) => {
              const r = await searchEntries({
                query: req.query,
                namespace: req.namespace || namespace,
                limit: req.limit || limit * 3,
                threshold: req.threshold ?? threshold,
                provenanceFilter,
                dbPath,
              });
              return {
                results: r.results.map(e => ({
                  // #2271: searchEntries() truncates ids to 12 chars ("entry_" +
                  // the leading digits of Date.now()), so entries written within
                  // ~2.8h share one id and RRF fused them into a single result.
                  // SmartRetrieval dedupes on id: give it the (namespace, key) tuple.
                  id: JSON.stringify([e.namespace, e.key]),
                  key: e.key,
                  content: e.content,
                  score: e.score,
                  rawScore: e.score,
                  namespace: e.namespace,
                  provenanceType: e.provenanceType,
                  // Dream Cycle 2026-09-03: thread the already-computed
                  // embedding through so SmartRetrieval's MMR step can use
                  // cosine similarity instead of a text-overlap proxy.
                  embedding: e.embedding,
                })),
              };
            };

            const smartResult = await smartSearch(rawSearch, {
              query,
              namespace,
              limit,
              threshold,
            });

            const duration = performance.now() - startTime;

            const results = smartResult.results.map((r: { content: string; key: string; namespace: string; score: number; rawScore?: number; provenanceType?: string }) => {
              let value: unknown = r.content;
              try { value = JSON.parse(r.content); } catch { /* keep as string */ }
              return {
                key: r.key,
                namespace: r.namespace,
                value,
                similarity: r.rawScore,
                rankingScore: r.score,
                provenanceType: r.provenanceType,
              };
            });

            const smartNearMisses = results.length === 0 && thresholdWasDefault
              ? await nearMisses(searchEntries, { query, namespace, provenanceFilter, dbPath })
              : undefined;

            return {
              query,
              results,
              total: results.length,
              ...(smartNearMisses ?? {}),
              ...scopeInfo,
              ...(scopeInfo.scope ? { namespace } : {}),
              searchTime: `${duration.toFixed(2)}ms`,
              backend: 'SmartRetrieval (RRF + MMR + Recency)',
              stats: smartResult.stats,
            };
          }

          // smart=true but smartSearch unavailable on installed package.
          // Fall through to plain search with an explicit warning.
          smartFallbackReason = smartFallbackReason
            ?? 'smartSearch is not exported by the installed @claude-flow/memory build (likely a release lag — see #1846). Falling back to standard semantic search.';
        }

        // Original non-smart path (unchanged) — also reached when smart was
        // requested but unavailable. We attach `smartFallback` to the
        // response so callers can see the degradation explicitly.
        // ADR-323: the same filter is also passed into every raw search used
        // by SmartRetrieval above, so query expansion cannot widen trust scope.
        const result = await searchEntries({
          query,
          namespace,
          limit,
          threshold,
          provenanceFilter,
          dbPath,
        });

        if (!result.success) {
          return { query, results: [], total: 0, error: result.error };
        }

        const duration = performance.now() - startTime;

        // Parse JSON values in results
        const results = result.results.map(r => {
          let value: unknown = r.content;
          try {
            value = JSON.parse(r.content);
          } catch {
            // Keep as string
          }

          return {
            key: r.key,
            namespace: r.namespace,
            value,
            similarity: r.score,
            provenanceType: r.provenanceType,
          };
        });

        const nearMissInfo = results.length === 0 && thresholdWasDefault
          ? await nearMisses(searchEntries, { query, namespace, provenanceFilter, dbPath })
          : undefined;

        return {
          query,
          results,
          total: results.length,
          ...(nearMissInfo ?? {}),
          ...scopeInfo,
          ...(scopeInfo.scope ? { namespace } : {}),
          searchTime: `${duration.toFixed(2)}ms`,
          backend: 'HNSW + sql.js',
          ...(smartFallbackReason ? { smartFallback: smartFallbackReason } : {}),
        };
      } catch (error) {
        return {
          query,
          results: [],
          total: 0,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  },
  {
    name: 'memory_delete',
    description: 'Remove a stored memory entry by exact (namespace, key). Use when a previously stored decision is invalidated or contains stale data. No native equivalent — Write to a file does not affect the .swarm/memory.db SQLite store.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Memory key' },
        namespace: { type: 'string', description: 'Namespace (default: "default")' },
        dbPath: { type: 'string', description: 'Explicit SQLite store to read/write; omit to use the MCP default (the native/AgentDB sibling).' },
      },
      required: ['key'],
    },
    handler: async (input, context) => {
      const missingKey = missingRequiredString(input, 'key', 'memory_delete');
      if (missingKey) {
        return { success: false, key: input.key, namespace: input.namespace, deleted: false, ...missingKey };
      }

      const dbPath = resolveDbPathOption(input.dbPath, context);
      if (!dbPath) await ensureInitialized();
      const { deleteEntry } = await getMemoryFunctions();

      const key = input.key as string;
      const namespace = (input.namespace as string) || 'default';

      validateMemoryInput(key, undefined, undefined, namespace);

      try {
        const result = await deleteEntry({ key, namespace, dbPath });

        return {
          success: result.deleted,
          key,
          namespace,
          deleted: result.deleted,
          ...(result.success === false ? { error: result.error || 'Memory delete failed' } : {}),
          hnswIndexInvalidated: result.deleted,
          backend: await describeBackend(),
        };
      } catch (error) {
        return {
          success: false,
          key,
          namespace,
          deleted: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  },
  {
    name: 'memory_list',
    description: 'Enumerate stored memory entries (optionally filtered by namespace/tags) without semantic search. Use when native Glob is wrong because the entries are not files (they live in .swarm/memory.db). For inspection / audit / "what is in my memory" — pair with memory_search for retrieval-by-meaning.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: 'Filter by namespace' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Require entries to include all of these tags (AND). Matches the description claim "optionally filtered by namespace/tags".',
        },
        limit: { type: 'number', description: 'Maximum results (default: 50)' },
        offset: { type: 'number', description: 'Offset for pagination (default: 0)' },
        dbPath: { type: 'string', description: 'Explicit SQLite store to read/write; omit to use the MCP default (the native/AgentDB sibling).' },
      },
    },
    handler: async (input, context) => {
      const dbPath = resolveDbPathOption(input.dbPath, context);
      if (!dbPath) await ensureInitialized();
      const { listEntries } = await getMemoryFunctions();

      const namespace = input.namespace as string | undefined;
      const tags = Array.isArray(input.tags)
        ? (input.tags as unknown[]).filter((t): t is string => typeof t === 'string' && t.length > 0)
        : undefined;
      const limit = (input.limit as number) || 50;
      const offset = (input.offset as number) || 0;

      if (namespace) { const vNs = validateIdentifier(namespace, 'namespace'); if (!vNs.valid) throw new Error(vNs.error); }

      try {
        const result = await listEntries({
          namespace,
          tags,
          limit,
          offset,
          dbPath,
        });

        // #4622: a failed query is not an empty store. Without this, a
        // listing that could not read the database came back as a
        // successful, empty inventory.
        if (result.success === false) {
          return {
            success: false,
            entries: [],
            total: 0,
            limit,
            offset,
            error: result.error || 'listEntries reported failure',
          };
        }

        const entries = result.entries.map(e => ({
          key: e.key,
          namespace: e.namespace,
          tags: e.tags ?? [],
          storedAt: e.createdAt,
          updatedAt: e.updatedAt,
          accessCount: e.accessCount,
          hasEmbedding: e.hasEmbedding,
          size: e.size,
        }));

        return {
          entries,
          total: result.total,
          limit,
          offset,
          backend: await describeBackend(),
        };
      } catch (error) {
        return {
          success: false,
          entries: [],
          total: 0,
          limit,
          offset,
          error: error instanceof Error ? error.message : 'Unknown error',
        };
      }
    },
  },
  {
    name: 'memory_stats',
    description: 'Get memory storage statistics including HNSW index status Use when native Read/Write is wrong because you need (a) cross-session retrieval by semantic similarity (vector embeddings) not by file path, (b) namespacing across projects without managing directory layout, or (c) the .swarm/memory.db audit trail. For one-shot file I/O, native Read/Write is fine.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        dbPath: { type: 'string', description: 'Explicit SQLite store to read/write; omit to use the MCP default (the native/AgentDB sibling).' },
      },
    },
    handler: async (input, context) => {
      if (input.dbPath !== undefined && (typeof input.dbPath !== 'string' || !input.dbPath.trim())) {
        return memoryStatsUnavailable('dbPath must be a non-empty string');
      }
      const dbPath = resolveDbPathOption(input.dbPath, context);
      // An explicit read must not initialize or migrate the unrelated default store.
      if (!dbPath) await ensureInitialized();
      const { listEntries } = await getMemoryFunctions();

      // #3311: the store's own listing decides whether memory is there.
      // `checkMemoryInitialization` opens a whole-image sql.js snapshot of
      // the main database file, which cannot include live SQLite WAL frames
      // — so a store the bridge reads and searches perfectly well came back
      // `initialized: false` from this tool alone. The probe is still read
      // below, for the version and feature labels it is the only source of,
      // but it no longer gets to overrule a working store.
      let listing: ListPage<{ namespace: string; hasEmbedding: boolean; createdAt?: string | number }>;
      try {
        listing = await collectAllEntries(listEntries, dbPath);
      } catch (error) {
        return memoryStatsUnavailable(error instanceof Error ? error.message : 'Unknown error');
      }
      if (!listing.success) {
        // A failed query is not an empty store. Reporting zeros here is
        // what made a WAL refusal look like "you have no memories".
        return memoryStatsUnavailable(listing.error || 'listEntries reported failure');
      }

      // Object.create(null): a namespace literally named `__proto__` is a
      // legal key, and assigning it on an object literal sets the prototype
      // instead of counting anything — so that namespace's entries vanished
      // from the breakdown while still being counted in the total.
      const namespaces: Record<string, number> = Object.create(null) as Record<string, number>;
      let withEmbeddings = 0;
      let oldest = Infinity;
      let newest = -Infinity;
      for (const entry of listing.entries) {
        namespaces[entry.namespace] = (namespaces[entry.namespace] || 0) + 1;
        if (entry.hasEmbedding) withEmbeddings++;
        // AgentDB returns INTEGER epoch milliseconds; legacy sql.js rows
        // may expose ISO strings or numeric strings from SQLite TEXT affinity.
        const rawCreated = entry.createdAt;
        const millis = typeof rawCreated === 'number'
          ? rawCreated
          : typeof rawCreated === 'string' && /^-?\d+$/.test(rawCreated)
            ? Number(rawCreated)
            : Date.parse(rawCreated ?? '');
        const created = new Date(millis).getTime();
        if (Number.isFinite(created)) {
          oldest = Math.min(oldest, created);
          newest = Math.max(newest, created);
        }
      }

      const counted = listing.entries.length;
      const status = await readMemoryStatusLabels(dbPath);
      let totalSize: string | null = null;
      if (dbPath) {
        try {
          let bytes = statSync(dbPath).size;
          try { bytes += statSync(dbPath + '-wal').size; } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          totalSize = `${bytes} B`;
        } catch { /* unavailable file metadata is unknown, not zero */ }
      }

      return {
        initialized: true,
        totalEntries: listing.total,
        ...(dbPath ? { location: dbPath, totalSize } : {}),
        oldestEntry: counted >= listing.total && Number.isFinite(oldest) ? new Date(oldest).toISOString() : null,
        newestEntry: counted >= listing.total && Number.isFinite(newest) ? new Date(newest).toISOString() : null,
        entriesCounted: counted,
        // The breakdown below covers `entriesCounted` rows, which is every
        // row unless the listing was truncated; say so rather than letting
        // a partial count read as the whole store.
        ...(counted < listing.total ? { truncated: true } : {}),
        entriesWithEmbeddings: withEmbeddings,
        embeddingCoverage: counted > 0
          ? `${((withEmbeddings / counted) * 100).toFixed(1)}%`
          : '0%',
        namespaces: { ...namespaces },
        backend: await describeBackend(),
        version: status.version || '3.0.0',
        features: status.features || {
          vectorEmbeddings: true,
          hnswIndex: true,
          semanticSearch: true,
        },
      };
    },
  },
  {
    name: 'memory_migrate',
    description: 'Manually trigger migration from legacy JSON store to sql.js Use when native Read/Write is wrong because you need (a) cross-session retrieval by semantic similarity (vector embeddings) not by file path, (b) namespacing across projects without managing directory layout, or (c) the .swarm/memory.db audit trail. For one-shot file I/O, native Read/Write is fine.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: 'Force re-migration even if already done' },
      },
    },
    handler: async (input) => {
      const force = input.force as boolean;

      // Remove the migration marker if forcing. hasLegacyStore() checks the marker
      // beside the legacy store, so that is the one force must clear (#4194);
      // the old .swarm marker path is cleared too for compatibility.
      if (force) {
        for (const markerPath of [
          resolve(join(LEGACY_MEMORY_DIR, MIGRATION_MARKER)),
          getMigrationMarkerPath(),
        ]) {
          if (existsSync(markerPath)) {
            unlinkSync(markerPath);
          }
        }
      }

      // Check for legacy data
      const legacyStore = loadLegacyStore();
      if (!legacyStore || Object.keys(legacyStore.entries).length === 0) {
        return {
          success: true,
          message: 'No legacy data to migrate',
          migrated: 0,
        };
      }

      // A marker beside the store means a migration already ran; ensureInitialized
      // would move nothing, so say so instead of reporting the store's size.
      if (!hasLegacyStore()) {
        return {
          success: true,
          message: 'Legacy store already migrated (marker present); nothing was moved. Pass force: true to re-run.',
          migrated: 0,
          total: Object.keys(legacyStore.entries).length,
        };
      }

      // Run migration via ensureInitialized; an explicit call retries a failed
      // automatic attempt.
      autoMigrationFailed = false;
      lastMigration = null;
      await ensureInitialized();

      // ensureInitialized swallows errors; it records what it did in lastMigration.
      const outcome = lastMigration as MigrationOutcome | null;
      if (!outcome) {
        return {
          success: false,
          message: 'Migration did not complete; no entries were recorded as migrated. See the MCP server log.',
          migrated: 0,
          total: Object.keys(legacyStore.entries).length,
        };
      }

      const failed = outcome.failures.length;
      const keptNote = outcome.kept ? `; ${outcome.kept} key(s) already in the store were kept` : '';
      return {
        success: failed === 0,
        message: failed === 0
          ? `Migration completed${keptNote}`
          : `Migration incomplete: ${outcome.migrated} of ${outcome.total} entries migrated, ${failed} failed${keptNote}. `
            + 'The legacy store was left in place; run memory_migrate again to retry.',
        migrated: outcome.migrated,
        kept: outcome.kept,
        failed,
        total: outcome.total,
        ...(failed ? { errors: outcome.failures.slice(0, 10) } : {}),
        backend: await describeBackend(),
      };
    },
  },

  // ===== Claude Code Memory Bridge Tools =====

  {
    name: 'memory_import_claude',
    description: 'Import Claude Code auto-memory files into AgentDB with ONNX vector embeddings. Reads ~/.claude/projects/*/memory/*.md files, parses YAML frontmatter, splits into sections, and stores with 384-dim embeddings for semantic search. Use allProjects=true to import from ALL Claude projects. Pass projectPath to override cwd-based detection (#1883 — required when Ruflo runs in WSL but Claude Code is on Windows). Pass excludeFilePatterns (glob list) or excludeFiles (absolute path list) to skip voice-load-bearing, PII, or persona-restricted files (#1937). Use when native Read/Write is wrong because you need (a) cross-session retrieval by semantic similarity (vector embeddings) not by file path, (b) namespacing across projects without managing directory layout, or (c) the .swarm/memory.db audit trail. For one-shot file I/O, native Read/Write is fine.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        allProjects: { type: 'boolean', description: 'Import from all Claude projects (default: current project only)' },
        namespace: { type: 'string', description: 'Target namespace (default: "claude-memories")' },
        projectPath: { type: 'string', description: '#1883 — explicit project path to hash, used when cwd does not match Claude Code\'s view (e.g. WSL bridge to Windows host). Pass the canonical project root as Claude Code sees it.' },
        excludeFilePatterns: {
          type: 'array',
          maxItems: MAX_EXCLUDE_PATTERNS,
          items: { type: 'string', maxLength: MAX_EXCLUDE_PATTERN_LENGTH },
          description: '#1937 — glob patterns matched against the absolute file path. Files matching ANY pattern are skipped. Supports `*` (any chars within a path segment), `**` (any chars including separators), and `?` (single char). At most 64 patterns, 1024 characters and 32 wildcard operators per pattern. Examples: `**/voice-*.md`, `**/persona-*.md`. Combine with excludeFiles for explicit paths.',
        },
        excludeFiles: {
          type: 'array',
          items: { type: 'string' },
          description: '#1937 — absolute file paths to skip verbatim. Faster than a pattern when the list is known ahead of time (operator captured baselines). Combine with excludeFilePatterns.',
        },
      },
    },
    handler: async (input) => {
      let excludeMatchers: Array<(path: string) => boolean>;
      try {
        excludeMatchers = compileExclusionPatterns(input.excludeFilePatterns);
      } catch (error) {
        return { success: false, imported: 0, error: (error as Error).message };
      }
      await ensureInitialized();
      const { storeEntry } = await getMemoryFunctions();

      const ns = (input.namespace as string) || 'claude-memories';
      if (input.namespace) { const vNs = validateIdentifier(ns, 'namespace'); if (!vNs.valid) return { success: false, imported: 0, error: vNs.error }; }
      const allProjects = input.allProjects as boolean;
      const projectPathOverride = input.projectPath as string | undefined;
      const claudeProjectsDir = join(homedir(), '.claude', 'projects');

      // #1937 — voice-fidelity / persona-restricted exclusion.
      const excludeFilesList = Array.isArray(input.excludeFiles) ? new Set(input.excludeFiles as string[]) : new Set<string>();
      const isExcluded = (absPath: string): boolean => {
        if (excludeFilesList.has(absPath)) return true;
        return excludeMatchers.some(matches => matches(absPath));
      };

      // Find memory files
      const memoryFiles: Array<{ path: string; project: string; file: string }> = [];

      let excludedByPattern = 0;

      if (allProjects) {
        // Scan all projects
        if (existsSync(claudeProjectsDir)) {
          try {
            for (const project of readdirSync(claudeProjectsDir, { withFileTypes: true })) {
              if (!project.isDirectory()) continue;
              const memDir = join(claudeProjectsDir, project.name, 'memory');
              if (!existsSync(memDir)) continue;
              for (const file of readdirSync(memDir).filter((f: string) => f.endsWith('.md'))) {
                const absPath = join(memDir, file);
                if (isExcluded(absPath)) { excludedByPattern++; continue; }
                memoryFiles.push({ path: absPath, project: project.name, file });
              }
            }
          } catch { /* scan error */ }
        }
      } else {
        // #1883 — current project: try multiple candidate hashes (POSIX, WSL-translated,
        // leading-dash-stripped, space-replaced). Caller can pass projectPath to override.
        const resolved = resolveProjectMemoryDir(claudeProjectsDir, projectPathOverride);
        if (resolved) {
          try {
            for (const file of readdirSync(resolved.memDir).filter((f: string) => f.endsWith('.md'))) {
              const absPath = join(resolved.memDir, file);
              if (isExcluded(absPath)) { excludedByPattern++; continue; }
              memoryFiles.push({ path: absPath, project: resolved.projectHash, file });
            }
          } catch { /* scan error */ }
        }
      }

      if (memoryFiles.length === 0) {
        return { success: true, imported: 0, message: 'No Claude memory files found' };
      }

      let imported = 0;
      let skipped = 0;
      const importErrors: string[] = [];
      // #1791.8 — Claude Code's `~/.claude/projects/` accumulates historical
      // project_id directories (truncated forms, sandbox cwds, renamed
      // workspaces) that all contain copies of the same memory files. The
      // previous import indexed each copy under a different `project_id`
      // prefix, producing 5–8x duplication on long-lived homes. Dedupe by
      // file content hash so the same memory is imported once even if it
      // appears under several project directories.
      const seenContentHashes = new Set<string>();
      let duplicatesSkipped = 0;
      const projects = new Set<string>();

      for (const memFile of memoryFiles) {
        projects.add(memFile.project);
        try {
          const content = readFileSync(memFile.path, 'utf-8');

          // #1791.8 — Skip if we've already imported this exact content under
          // a different project_id directory.
          const contentHash = createHash('sha256').update(content).digest('hex').slice(0, 16);
          if (seenContentHashes.has(contentHash)) {
            duplicatesSkipped++;
            continue;
          }
          seenContentHashes.add(contentHash);

          const frontmatterMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
          let name = memFile.file.replace('.md', '');
          let body = content;

          if (frontmatterMatch) {
            const yaml = frontmatterMatch[1];
            body = frontmatterMatch[2].trim();
            const nameMatch = yaml.match(/^name:\s*(.+)$/m);
            if (nameMatch) name = nameMatch[1].trim();
          }

          // Split into sections for granular search. Persist each full section:
          // clipping at 4096 characters silently discarded its searchable tail (#3217).
          const sections = body.split(/^(?=## )/m).filter(s => s.trim().length > 20);

          if (sections.length === 0 && body.length > 10) {
            // #1884 — sanitize key so memory_delete can later remove it. Without
            // this, dangerous chars from frontmatter `name` strand the key.
            const key = sanitizeMemoryKey(`claude:${memFile.project}:${name}`);
            const stored = await storeEntry({ key, value: body, namespace: ns, generateEmbeddingFlag: true, upsert: true });
            if (!stored.success) throw new Error(stored.error || `Failed to store ${key}`);
            imported++;
          } else {
            for (const section of sections) {
              const titleMatch = section.match(/^##\s+(.+)/);
              const sectionTitle = titleMatch ? titleMatch[1].trim() : name;
              const sectionBody = section.replace(/^##\s+.+\r?\n/, '').trim();
              if (sectionBody.length < 10) continue;
              // #1884 — sanitize so any dangerous chars in the heading don't
              // produce keys memory_delete will reject.
              const key = sanitizeMemoryKey(`claude:${memFile.project}:${name}:${sectionTitle.slice(0, 50)}`);
              const stored = await storeEntry({ key, value: sectionBody, namespace: ns, generateEmbeddingFlag: true, upsert: true });
              if (!stored.success) throw new Error(stored.error || `Failed to store ${key}`);
              imported++;
            }
          }
        } catch (err) {
          skipped++;
          // Say why a file was skipped instead of returning a bare failure (#4197).
          if (importErrors.length < 5) {
            importErrors.push(`${memFile.path}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // AUDIT #3: report the embedding backend truthfully — a hash-fallback
      // import is NOT semantically searchable, so an operator must not read
      // "ONNX ... (384-dim)" when the vectors are mock.
      let importBackend: 'onnx' | 'mock' | 'unknown' = 'unknown';
      try {
        const { generateEmbedding } = await import('../memory/memory-initializer.js');
        const probe = await generateEmbedding('memory_import_claude backend probe');
        importBackend = probe.backend ?? 'unknown';
      } catch { /* probe failed — leave 'unknown' */ }

      return {
        success: skipped === 0,
        imported,
        skipped,
        duplicatesSkipped,
        excludedByPattern,
        ...(importErrors.length > 0 ? { errors: importErrors } : {}),
        files: memoryFiles.length,
        projects: projects.size,
        namespace: ns,
        embedding: `all-MiniLM-L6-v2 (384-dim, backend=${importBackend})`,
        embeddingBackend: importBackend,
      };
    },
  },

  {
    name: 'memory_bridge_status',
    description: 'Show Claude Code memory bridge status — AgentDB vectors, SONA learning, intelligence patterns, and connection health. Use when native Read/Write is wrong because you need (a) cross-session retrieval by semantic similarity (vector embeddings) not by file path, (b) namespacing across projects without managing directory layout, or (c) the .swarm/memory.db audit trail. For one-shot file I/O, native Read/Write is fine.',
    category: 'memory',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      await ensureInitialized();

      // Count Claude memory files
      const claudeProjectsDir = join(homedir(), '.claude', 'projects');
      let claudeFiles = 0;
      let claudeProjects = 0;
      if (existsSync(claudeProjectsDir)) {
        try {
          for (const project of readdirSync(claudeProjectsDir, { withFileTypes: true })) {
            if (!project.isDirectory()) continue;
            const memDir = join(claudeProjectsDir, project.name, 'memory');
            if (!existsSync(memDir)) continue;
            const files = readdirSync(memDir).filter((f: string) => f.endsWith('.md'));
            if (files.length > 0) { claudeProjects++; claudeFiles += files.length; }
          }
        } catch { /* ignore */ }
      }

      // AgentDB status
      // #1940: previously used `allEntries.entries.length` for the totals,
      // but `listEntries({})` returns the first 20 entries with a separate
      // `total` field for the full row count. So `memory_bridge_status`
      // reported `totalEntries: 0`...20 even when the DB had hundreds of
      // rows. Use `.total` for the count, and surface the namespaces with
      // entries so the report matches what's actually in the store.
      let agentdbEntries = 0;
      let claudeMemoryEntries = 0;
      const namespaceCounts: Record<string, number> = {};
      try {
        const { listEntries } = await getMemoryFunctions();
        const allEntries = await listEntries({});
        agentdbEntries = (allEntries as { total?: number })?.total
          ?? allEntries?.entries?.length ?? 0;
        const claudeEntries = await listEntries({ namespace: 'claude-memories' });
        claudeMemoryEntries = (claudeEntries as { total?: number })?.total
          ?? claudeEntries?.entries?.length ?? 0;
        // Per-namespace counts for the namespaces the reporter referenced
        // (#1940). Best-effort — a namespace with 0 entries is omitted.
        for (const ns of ['default', 'patterns', 'claude-memories', 'auto-memory', 'tasks', 'feedback', 'pretrain']) {
          try {
            const r = await listEntries({ namespace: ns });
            const t = (r as { total?: number })?.total ?? r?.entries?.length ?? 0;
            if (t > 0) namespaceCounts[ns] = t;
          } catch { /* skip per-namespace failure */ }
        }
      } catch { /* ignore */ }

      // Intelligence status
      let intelligence = { sonaEnabled: false, patternsLearned: 0, trajectoriesRecorded: 0 };
      try {
        const int = await import('../memory/intelligence.js');
        const stats = int.getIntelligenceStats?.();
        if (stats) intelligence = { sonaEnabled: stats.sonaEnabled, patternsLearned: stats.patternsLearned, trajectoriesRecorded: stats.trajectoriesRecorded };
      } catch { /* not initialized */ }

      // AUDIT #3: probe the embedding backend so operators can tell real ONNX
      // output from the deterministic hash fallback (which has inverted/
      // meaningless semantics). Without this, the status string reports the
      // model name unconditionally and mock output is indistinguishable.
      let embeddingBackend: 'onnx' | 'mock' | 'unknown' = 'unknown';
      try {
        const { generateEmbedding } = await import('../memory/memory-initializer.js');
        const probe = await generateEmbedding('memory_bridge_status backend probe');
        embeddingBackend = probe.backend ?? 'unknown';
      } catch { /* probe failed — leave 'unknown' */ }

      const embeddingLabel = `all-MiniLM-L6-v2 (384-dim, backend=${embeddingBackend})`;

      return {
        claudeCode: { memoryFiles: claudeFiles, projects: claudeProjects },
        agentdb: {
          totalEntries: agentdbEntries,
          claudeMemoryEntries,
          namespaces: namespaceCounts,
          backend: embeddingBackend === 'mock' ? 'sql.js + MOCK (hash fallback)' : 'sql.js + ONNX',
          embeddingBackend,
        },
        intelligence,
        // #1940: report 'connected' whenever ANY namespace has imported
        // content, not just `claude-memories` — the bridge can be in active
        // use from other import paths (e.g. plugin namespaces, task memory).
        bridge: {
          status: agentdbEntries > 0 ? 'connected' : 'not-synced',
          embedding: embeddingLabel,
          embeddingBackend,
        },
      };
    },
  },

  {
    name: 'memory_search_unified',
    description: 'Search across both Claude Code memories and AgentDB entries using semantic vector similarity. Returns merged, deduplicated results from all namespaces. Use when native Read/Write is wrong because you need (a) cross-session retrieval by semantic similarity (vector embeddings) not by file path, (b) namespacing across projects without managing directory layout, or (c) the .swarm/memory.db audit trail. For one-shot file I/O, native Read/Write is fine.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (natural language)' },
        limit: { type: 'number', description: 'Max results (default: 10)' },
        namespace: { type: 'string', description: 'Filter to a single namespace (mutually exclusive with `namespaces`)' },
        namespaces: { type: 'array', items: { type: 'string' }, description: 'Explicit list of namespaces to fan out across (overrides defaults and env)' },
      },
      required: ['query'],
    },
    handler: async (input) => {
      const missingQuery = missingRequiredString(input, 'query', 'memory_search_unified');
      if (missingQuery) {
        return { success: false, query: input.query, results: [], total: 0, ...missingQuery };
      }

      const startTime = performance.now();
      await ensureInitialized();
      const { searchEntries, listEntries } = await getMemoryFunctions();
      validateMemoryInput(undefined, undefined, input.query as string);

      const query = input.query as string;
      const limit = (input.limit as number) ?? 10;
      const ns = input.namespace as string | undefined;
      const nsList = Array.isArray(input.namespaces) ? (input.namespaces as string[]) : undefined;

      if (ns) { const vNs = validateIdentifier(ns, 'namespace'); if (!vNs.valid) return { success: false, query, results: [], total: 0, error: vNs.error }; }
      if (nsList) {
        for (const n of nsList) { const v = validateIdentifier(n, 'namespaces[]'); if (!v.valid) return { success: false, query, results: [], total: 0, error: v.error }; }
      }

      // #2246 fix: namespace resolution priority is
      //   1. explicit single `namespace` (back-compat)
      //   2. explicit `namespaces: string[]` (new in 3.10.29)
      //   3. env var CLAUDE_FLOW_MEMORY_SEARCH_NAMESPACES (CSV)
      //   4. dynamic enumeration via listEntries({}) over the actual store
      //   5. legacy 6-namespace hardcode as last-resort fallback
      // The legacy default was silently missing ~95% of entries on stores with
      // custom namespaces (issue #2246). Dynamic enumeration fixes that.
      const LEGACY_DEFAULT = ['default', 'claude-memories', 'auto-memory', 'patterns', 'tasks', 'feedback'];
      let namespaces: string[];
      let namespaceSource: 'param-single' | 'param-list' | 'env' | 'dynamic' | 'legacy-fallback';
      if (ns) {
        namespaces = [ns]; namespaceSource = 'param-single';
      } else if (nsList && nsList.length > 0) {
        namespaces = nsList; namespaceSource = 'param-list';
      } else if (process.env.CLAUDE_FLOW_MEMORY_SEARCH_NAMESPACES) {
        namespaces = process.env.CLAUDE_FLOW_MEMORY_SEARCH_NAMESPACES.split(',').map(s => s.trim()).filter(Boolean);
        namespaceSource = 'env';
      } else {
        // Dynamic enumeration — list all entries and collect distinct namespaces.
        // Cap entries at 100k to bound memory; in practice this is fast (<200ms).
        try {
          const all = await listEntries({ limit: 100000, readOnly: true });
          const seenNs = new Set<string>();
          for (const e of all?.entries ?? []) if (e.namespace) seenNs.add(e.namespace);
          namespaces = seenNs.size > 0 ? Array.from(seenNs).sort() : LEGACY_DEFAULT;
          namespaceSource = seenNs.size > 0 ? 'dynamic' : 'legacy-fallback';
        } catch {
          namespaces = LEGACY_DEFAULT; namespaceSource = 'legacy-fallback';
        }
      }

      type UnifiedHit = { key: string; content: string; score: number; namespace: string; source: string };

      // #4876: namespaces are searched concurrently (bounded) instead of one
      // after another. Each search is a read of the same store and keeps no
      // shared mutable state, so they are independent. Results land in a slot
      // per namespace and are flattened in namespace order, so the merge below
      // sees exactly the sequence the sequential loop produced. Failures are
      // collected instead of swallowed, so success:true no longer hides
      // namespaces that were never searched.
      const NAMESPACE_CONCURRENCY = 4;
      const perNamespace: UnifiedHit[][] = namespaces.map(() => []);
      const namespaceErrors: Array<{ namespace: string; error: string }> = [];
      const failedAt: Array<string | undefined> = namespaces.map(() => undefined);

      const searchOne = async (index: number): Promise<void> => {
        const searchNs = namespaces[index];
        try {
          const r = await searchEntries({ query, namespace: searchNs, limit: limit * 2 });
          if (r && r.success === false && r.error) {
            failedAt[index] = String(r.error);
            return;
          }
          for (const entry of r?.results ?? []) {
            perNamespace[index].push({
              key: entry.key || entry.id || '',
              content: (entry.content || (entry as any).value || '').toString().slice(0, 200),
              score: entry.score || 0,
              namespace: searchNs,
              source: searchNs === 'claude-memories' ? 'claude-code' : searchNs === 'auto-memory' ? 'auto-memory' : 'agentdb',
            });
          }
        } catch (error) {
          failedAt[index] = error instanceof Error ? error.message : String(error);
        }
      };

      let nextIndex = 0;
      const worker = async (): Promise<void> => {
        while (nextIndex < namespaces.length) {
          const index = nextIndex++;
          await searchOne(index);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(NAMESPACE_CONCURRENCY, namespaces.length) }, () => worker()),
      );

      failedAt.forEach((error, index) => {
        if (error !== undefined) namespaceErrors.push({ namespace: namespaces[index], error });
      });
      const allResults: UnifiedHit[] = perNamespace.flat();

      // Sort by score, deduplicate by (namespace, key), take top N. An entry is
      // identified by both (see #2271), so the same key in another namespace is
      // a different entry and must not be dropped as a duplicate.
      allResults.sort((a, b) => b.score - a.score);
      const seen = new Set<string>();
      const deduplicated = allResults.filter(r => {
        const id = JSON.stringify([r.namespace, r.key]);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      }).slice(0, limit);

      const duration = performance.now() - startTime;
      const namespacesFailed = namespaceErrors.length;

      return {
        // Partial coverage still succeeds; only a search where every
        // namespace failed is a failure (#4876).
        success: namespaces.length === 0 || namespacesFailed < namespaces.length,
        query,
        results: deduplicated,
        total: deduplicated.length,
        searchedNamespaces: namespaces,
        namespaceSource,        // #2246 — surface how the namespace list was resolved
        namespacesSearched: namespaces.length,
        namespacesFailed,
        namespaceErrors,
        // #4876: elapsed time, not a timestamp.
        searchTime: `${duration.toFixed(2)}ms`,
      };
    },
  },
  {
    // #1916: `ruflo status memory` (the detailed view) referenced an
    // unregistered `memory_detailed-stats` tool. memory_stats returns a
    // different shape; this returns what the CLI renders.
    name: 'memory_detailed-stats',
    description: 'Detailed memory-store report — backend, entry count, total bytes, per-namespace counts, and (placeholder) perf metrics. Use when native Read/Glob is wrong because the data lives in .swarm/memory.db, not files, and you want an aggregate health view. For a quick count use memory_stats; for "what is in memory" use memory_list.',
    category: 'memory',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      await ensureInitialized();
      const { listEntries } = await getMemoryFunctions();
      const all = await listEntries({ limit: 100000 });
      const nsCounts: Record<string, number> = {};
      let bytes = 0;
      for (const e of all.entries) {
        nsCounts[e.namespace] = (nsCounts[e.namespace] || 0) + 1;
        bytes += (e.size as number) || 0;
      }
      return {
        backend: await describeBackend(),
        entries: all.total ?? all.entries.length,
        size: bytes,
        namespaces: Object.entries(nsCounts).map(([name, entries]) => ({ name, entries })),
        performance: { avgSearchTime: 0, avgWriteTime: 0, cacheHitRate: 0, hnswEnabled: true },
        note: 'perf metrics are placeholders; HNSW is always enabled in the sql.js backend',
      };
    },
  },
  {
    // #1916: `ruflo memory cleanup` referenced an unregistered `memory_cleanup`
    // tool. Removes entries whose TTL has expired or whose last update is
    // older than the requested duration. Defaults to a dry run — pass
    // dryRun:false to actually delete.
    name: 'memory_cleanup',
    description: 'Prune memory entries whose TTL has expired or whose last update is older than olderThan (dry run by default; pass dryRun:false to delete). Use when native rm is wrong because the entries are rows in .swarm/memory.db, not files. For removing a specific known key use memory_delete. Low-quality pruning is delegated to the agentdb consolidation curator (#1916 follow-up).',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'Only report candidates, do not delete (default true)' },
        namespace: { type: 'string', description: 'Limit cleanup to one namespace' },
        olderThan: { type: 'string', description: 'Also prune entries last updated before this duration: a whole number from 1 to 9999 followed by h or d (e.g. "12h", "30d")' },
        expiredOnly: { type: 'boolean', description: 'Only prune entries whose TTL has expired; cannot be combined with olderThan' },
      },
    },
    handler: async (input) => {
      if (input.expiredOnly != null && typeof input.expiredOnly !== 'boolean') {
        throw new Error('expiredOnly must be a boolean');
      }
      if (input.expiredOnly === true && input.olderThan != null) {
        throw new Error('olderThan cannot be combined with expiredOnly');
      }
      let olderThanMs: number | undefined;
      if (input.olderThan != null) {
        if (typeof input.olderThan !== 'string' || !PERIOD.test(input.olderThan) || !/[hd]$/.test(input.olderThan)) {
          throw new Error('olderThan must be a whole number from 1 to 9999 followed by h or d (e.g. "12h", "30d")');
        }
        olderThanMs = periodSeconds(input.olderThan) * 1000;
      }
      await ensureInitialized();
      const { listEntries, deleteEntry } = await getMemoryFunctions();
      const startedAt = Date.now();
      const dryRun = input.dryRun !== false; // default true
      const namespace = input.namespace ? String(input.namespace) : undefined;
      if (namespace) { const v = validateIdentifier(namespace, 'namespace'); if (!v.valid) throw new Error(v.error); }
      // #4056: TTL hides expired rows from normal reads, so the cleanup has to ask for them.
      const all = await listEntries({ limit: 100000, namespace, includeExpired: true });
      // A refused read is not "nothing to clean".
      if (all.success === false) {
        return { success: false, dryRun, error: `Could not list memory entries: ${all.error || 'unknown error'}` };
      }
      const now = Date.now();
      const expired = all.entries.filter(e => {
        const exp = (e as { expiresAt?: string | number | null }).expiresAt;
        if (!exp) return false;
        const t = typeof exp === 'number' ? exp : Date.parse(String(exp));
        return Number.isFinite(t) && t < now;
      });
      const expiredKeys = new Set(expired.map(e => JSON.stringify([e.namespace, e.key])));
      const staleCutoff = olderThanMs === undefined ? undefined : now - olderThanMs;
      const stale = staleCutoff === undefined ? [] : all.entries.filter(e => {
        if (expiredKeys.has(JSON.stringify([e.namespace, e.key]))) return false;
        const raw = (e as { updatedAt?: string | number | null }).updatedAt;
        const updatedAt = typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && /^\d+$/.test(raw)
            ? Number(raw)
            : Date.parse(String(raw ?? ''));
        return Number.isFinite(updatedAt) && updatedAt < staleCutoff;
      });
      const candidates = [...expired, ...stale];
      let freedBytes = 0;
      let deleted = 0;
      let vectorsRemoved = 0;
      let failed = 0;
      const failures: string[] = [];
      if (!dryRun) {
        // Count only rows the store reports deleted. A row already gone
        // ({ success: true, deleted: false }) is neither deleted nor failed.
        for (const e of candidates) {
          let error: string | undefined;
          try {
            const r = await deleteEntry({ key: e.key, namespace: e.namespace });
            if (r?.deleted) { freedBytes += (e.size as number) || 0; deleted++; }
            else if (r?.success === false) error = r.error || 'Memory delete failed';
          } catch (err) {
            error = err instanceof Error ? err.message : String(err);
          }
          if (error) {
            failed++;
            if (failures.length < 10) failures.push(`${e.namespace}/${e.key}: ${error}`);
          }
        }
      } else {
        freedBytes = candidates.reduce((s, e) => s + ((e.size as number) || 0), 0);
      }
      if (!dryRun) {
        const { reconcileHNSWIndex } = await import('../memory/memory-initializer.js');
        vectorsRemoved = await reconcileHNSWIndex();
      }
      const formatted = freedBytes < 1024
        ? `${freedBytes} B`
        : freedBytes < 1024 * 1024
          ? `${(freedBytes / 1024).toFixed(1)} KiB`
          : `${(freedBytes / (1024 * 1024)).toFixed(1)} MiB`;
      return {
        success: failed === 0,
        ...(failed ? { error: `${failed} ${failed === 1 ? 'entry' : 'entries'} could not be deleted: ${failures.join('; ')}` } : {}),
        dryRun,
        candidates: { expired: expired.length, stale: stale.length, lowQuality: 0, total: candidates.length },
        deleted: { entries: dryRun ? 0 : deleted, vectors: vectorsRemoved, patterns: 0, failed },
        freed: { bytes: freedBytes, formatted },
        duration: Date.now() - startedAt,
        note: dryRun ? 'dry run — re-run with dryRun:false to delete' : undefined,
      };
    },
  },
  {
    // #1916: `ruflo memory compress` referenced an unregistered tool. The
    // sql.js backend has no on-disk compression; this reports current sizes.
    name: 'memory_compress',
    description: 'Report memory-store size breakdown (the sql.js backend has no on-disk compression — entries are already stored compactly; quantized embeddings via RaBitQ are configured elsewhere). Use when native du is wrong because the data is in .swarm/memory.db. For pruning expired entries use memory_cleanup.',
    category: 'memory',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      await ensureInitialized();
      const { listEntries } = await getMemoryFunctions();
      const all = await listEntries({ limit: 100000 });
      const bytes = all.entries.reduce((s, e) => s + ((e.size as number) || 0), 0);
      const human = `${bytes}B`;
      const sizes = { totalSize: human, vectorsSize: 'n/a', textSize: human, patternsSize: 'n/a', indexSize: 'n/a' };
      return {
        before: sizes,
        after: sizes,
        compression: { ratio: 1, savedBytes: 0, method: 'none' },
        note: 'sql.js backend has no on-disk compression; nothing to compress. (RaBitQ embedding quantization is a separate feature.)',
      };
    },
  },
  {
    // #1916: `ruflo memory export -o <file>` referenced an unregistered tool.
    // Dumps entry metadata (and values when the backend returns them) to JSON.
    name: 'memory_export',
    description: 'Export memory entries to a JSON file (keys, namespaces, timestamps, and values when available). Use when native Write is wrong because the data is rows in .swarm/memory.db, not a file you can copy. For ingesting an export elsewhere use memory_import. (CSV/binary output and embedding-vector export are follow-ups.)',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        outputPath: { type: 'string', description: 'File path to write the JSON export to' },
        format: { type: 'string', enum: ['json', 'csv', 'binary'], description: 'Export format (csv and binary fall back to json today)' },
        dbPath: { type: 'string', description: 'Explicit memory DB to export (default: the AgentDB store plus the CLI sibling)' },
        namespace: { type: 'string', description: 'Limit export to one namespace' },
        includeVectors: { type: 'boolean', description: 'Include embedding vectors (advisory — not exported yet)' },
      },
      required: ['outputPath'],
    },
    handler: async (input, context) => {
      const requestedOutput = String(input.outputPath ?? '');
      if (!requestedOutput) return { error: 'outputPath is required' };
      const outputPath = isLocalCliCall(context) ? resolve(requestedOutput) : containedWritePath(requestedOutput, ['.json']);
      if (!outputPath) return { error: 'outputPath must be a .json file inside the project directory (not a symlink, not in .git, not agent or tool configuration)' };
      if (!isLocalCliCall(context) && !mayReplaceWithExport(outputPath, isMemoryExport)) {
        return { error: `${requestedOutput} exists and is not a memory export; refusing to overwrite it` };
      }
      const requestedDbPath = resolveDbPathOption(input.dbPath, context);
      // An explicit file selection is a single-store read. Do not initialize or
      // migrate the unrelated default store just to export a snapshot.
      if (!requestedDbPath) await ensureInitialized();
      const { listEntries } = await getMemoryFunctions();
      const namespace = input.namespace ? String(input.namespace) : undefined;
      if (namespace) { const v = validateIdentifier(namespace, 'namespace'); if (!v.valid) throw new Error(v.error); }
      // #2073: pass includeContent so the value field carries the actual
      // entry body. Without this, `value` is always null because listEntries
      // strips content by default (callers pay for the JSON parse only when
      // they need it).
      // A successful export must cover the whole reported store. Read all
      // pages before touching an existing snapshot, including on read failure.
      type ExportEntry = Awaited<ReturnType<typeof listEntries>>['entries'][number];
      const readStore = async (dbPath?: string): Promise<{ entries: ExportEntry[] } | { error: string }> => {
        const out: ExportEntry[] = [];
        let total: number | undefined;
        do {
          const page = await listEntries({ limit: 10000, offset: out.length, namespace, includeContent: true, ...(dbPath ? { dbPath } : {}) });
          if (!page.success) return { error: page.error || 'Could not read memory for export' };
          total ??= page.total;
          if (page.entries.length === 0 && out.length < total) {
            return { error: `Incomplete memory export: read ${out.length} of ${total} entries` };
          }
          out.push(...page.entries);
        } while (out.length < total);
        return { entries: out };
      };
      const primary = await readStore(requestedDbPath);
      if ('error' in primary) return { error: primary.error };
      // #4148: the default reader is the AgentDB bridge, but the CLI's own store
      // (.swarm/memory.db, possibly encrypted) can hold rows the bridge never
      // sees, so an export silently covered one store and reported success. Read
      // the CLI store too and merge, newest copy of a (namespace, key) winning.
      const warnings: string[] = [];
      const stores: Array<{ store: string; entries: number }> = [
        { store: requestedDbPath ?? 'default', entries: primary.entries.length },
      ];
      const merged = new Map<string, ExportEntry>();
      const keep = (e: ExportEntry): void => {
        const id = `${e.namespace}\u0000${e.key}`;
        const have = merged.get(id);
        if (!have || String(e.updatedAt) > String(have.updatedAt)) merged.set(id, e);
      };
      primary.entries.forEach(keep);
      // The implicit default export still merges the sibling CLI store; an
      // explicit dbPath must cover exactly that file.
      if (!requestedDbPath) {
        const cliStore = await resolveCliStorePath();
        if (cliStore && existsSync(cliStore)) {
          const secondary = await readStore(cliStore);
          if ('error' in secondary) {
            warnings.push(`Could not read the CLI store ${cliStore} (${secondary.error}); the export covers the AgentDB store only.`);
          } else {
            stores.push({ store: cliStore, entries: secondary.entries.length });
            secondary.entries.forEach(keep);
          }
        }
      }
      const all = { entries: [...merged.values()] };
      const payload = {
        // ruflo-memory-export/v1.1: tags round-trip with export/import.
        // v1 importers ignore unknown fields; v1.1 importers restore tags.
        // expiresAt and provenanceType are additive fields (no schema bump, so
        // readers that match the schema string keep working); import also
        // keeps createdAt.
        schema: 'ruflo-memory-export/v1.1',
        exportedAt: new Date().toISOString(),
        namespace: namespace ?? null,
        count: all.entries.length,
        entries: all.entries.map(e => ({
          key: e.key,
          namespace: e.namespace,
          // #2073: `e.content` is the stored value string; `e.value` was a
          // never-populated alias. Fall back to null only if content is
          // missing for backward-compat with the schema.
          value: typeof e.content === 'string' ? e.content : ((e as { value?: unknown }).value ?? null),
          // Preserve tags so memory_import is lossless for tag sets.
          tags: Array.isArray(e.tags) ? e.tags : [],
          createdAt: e.createdAt, updatedAt: e.updatedAt, accessCount: e.accessCount, hasEmbedding: e.hasEmbedding, size: e.size,
          expiresAt: e.expiresAt ?? null,
          provenanceType: e.provenanceType ?? 'unknown',
        })),
      };
      try { writeFileSync(outputPath, JSON.stringify(payload, null, 2), 'utf-8'); }
      catch (e) { return { error: `Could not write ${outputPath}: ${(e as Error).message}` }; }
      const vectorsWithEmb = all.entries.filter(e => e.hasEmbedding).length;
      const fmt = typeof input.format === 'string' && input.format ? input.format : 'json';
      return {
        outputPath,
        format: fmt,
        exported: { entries: all.entries.length, vectors: vectorsWithEmb, patterns: 0 },
        stores,
        ...(warnings.length ? { warnings } : {}),
        fileSize: `${Buffer.byteLength(JSON.stringify(payload))}B`,
        note: fmt.toLowerCase() !== 'json' ? `${fmt.toUpperCase()} not implemented yet — wrote JSON` : undefined,
      };
    },
  },
  {
    // #1916: `ruflo memory import <file>` referenced an unregistered tool.
    // Reads a ruflo-memory-export JSON and re-stores each entry.
    // Honour `tags` on each entry (export v1.1+; ignored if absent).
    name: 'memory_import',
    description: 'Import memory entries from a JSON export file (produced by memory_export) into .swarm/memory.db, re-embedding values. Preserves tags when present in the export (ruflo-memory-export/v1.1+). Use when native Read is wrong because the data must be re-stored as memory rows (with new embeddings), not just read. For importing Claude Code\'s own memory files use memory_import_claude. Pair with memory_export on the source.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        inputPath: { type: 'string', description: 'Path to the JSON export file (maximum 16 MiB)' },
        merge: { type: 'boolean', description: 'Merge into existing entries (upsert) vs. fail on conflict (default true)' },
        namespace: { type: 'string', description: 'Override the namespace for all imported entries' },
        dbPath: { type: 'string', description: 'Database file to import into (defaults to the MCP memory store)' },
      },
      required: ['inputPath'],
    },
    handler: async (input, context) => {
      const dbPath = resolveDbPathOption(input.dbPath, context);
      const t0 = Date.now();
      // Values are re-embedded on import; count the vectors actually written
      // rather than reporting a constant 0 next to entries that show a vector.
      let vectors = 0;
      const requestedInput = String(input.inputPath ?? '');
      const inputPath = !requestedInput ? null
        : isLocalCliCall(context) ? (existsSync(requestedInput) ? resolve(requestedInput) : null)
        : containedReadPath(requestedInput);
      if (!inputPath) {
        return { error: isLocalCliCall(context) || !requestedInput
          ? `File not found: ${requestedInput || '(empty)'}`
          : 'inputPath must be an existing regular file inside the project directory (not a symlink)' };
      }
      let doc: { entries?: Array<{
        key: string; namespace?: string; value?: unknown; tags?: string[] | string;
        createdAt?: unknown; expiresAt?: unknown; provenanceType?: unknown;
      }> };
      try { doc = JSON.parse(readImportFile(inputPath).toString('utf-8')); }
      catch (error) { return { error: error instanceof SyntaxError
        ? 'inputPath is not a valid memory export (JSON parse failed)'
        : error instanceof Error ? error.message : 'Could not read memory import' }; }
      await ensureInitialized(dbPath);
      const { storeEntry } = await getMemoryFunctions();
      const entries = Array.isArray(doc.entries) ? doc.entries : [];
      const nsOverride = input.namespace ? String(input.namespace) : undefined;
      if (nsOverride) { const v = validateIdentifier(nsOverride, 'namespace'); if (!v.valid) throw new Error(v.error); }
      // #3570: validate every entry's namespace up front so a bad file writes nothing.
      if (!nsOverride) {
        for (const e of entries) {
          if (e && typeof e.key === 'string' && e.namespace !== undefined) {
            const v = validateIdentifier(String(e.namespace), 'namespace');
            if (!v.valid) throw new Error(v.error);
          }
        }
      }
      // #3570 follow-up: keys get the same up-front, all-or-nothing check.
      for (const e of entries) {
        if (e && typeof e.key === 'string') {
          const keyError = memoryKeyError(e.key);
          if (keyError) throw new Error(`${keyError}: ${JSON.stringify(e.key)}`);
        }
      }
      let imported = 0; let skipped = 0; let failed = 0; let withTags = 0; let expired = 0;
      const errors: string[] = [];
      const importedAt = Date.now();
      for (const e of entries) {
        if (!e || typeof e.key !== 'string') { skipped++; continue; }
        // Keep the row's TTL (as the time it has left), provenance and creation
        // time. A row whose TTL has already passed is not brought back.
        const expiresAt = epochMs(e.expiresAt);
        if (expiresAt !== null && expiresAt <= importedAt) { expired++; continue; }
        const ttl = expiresAt !== null ? Math.ceil((expiresAt - importedAt) / 1000) : undefined;
        const createdAt = epochMs(e.createdAt) ?? undefined;
        // 'unknown' (or no value) leaves an existing row's provenance as it is;
        // storeEntry rejects a value outside ADR-323's list, and the row is
        // reported as failed rather than imported with its provenance dropped.
        const provenanceType = typeof e.provenanceType === 'string' && e.provenanceType && e.provenanceType !== 'unknown'
          ? e.provenanceType : undefined;
        const value = typeof e.value === 'string' ? e.value : JSON.stringify(e.value ?? null);
        // Restore tags from export. Accept array or JSON/comma string
        // for robustness with hand-edited fidelity manifests.
        let tags: string[] = [];
        if (Array.isArray(e.tags)) {
          tags = e.tags.filter((t): t is string => typeof t === 'string' && t.length > 0);
        } else if (typeof e.tags === 'string' && e.tags.trim()) {
          try {
            const parsed = JSON.parse(e.tags);
            if (Array.isArray(parsed)) {
              tags = parsed.filter((t): t is string => typeof t === 'string' && t.length > 0);
            } else {
              tags = e.tags.split(',').map(s => s.trim()).filter(Boolean);
            }
          } catch {
            tags = e.tags.split(',').map(s => s.trim()).filter(Boolean);
          }
        }
        try {
          const result = await storeEntry({
            key: e.key, value, namespace: nsOverride ?? e.namespace ?? 'default', tags,
            upsert: input.merge !== false, dbPath, ttl, createdAt, provenanceType,
          });
          if (!result.success) throw new Error(result.error || 'Memory write was rejected');
          imported++;
          if (tags.length > 0) withTags++;
          if (result.embedding) vectors++;
        } catch (error) {
          failed++;
          if (errors.length < 10) errors.push(`${e.key}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return {
        success: failed === 0,
        error: failed > 0 ? `${failed} memory write(s) failed: ${errors.join('; ')}` : undefined,
        failed,
        inputPath,
        imported: { entries: imported, vectors, patterns: 0, withTags },
        skipped,
        expired,
        duration: Date.now() - t0,
      };
    },
  },
  {
    name: 'memory_list_scopes',
    description: 'List the AgentMemoryScope partitions (project, local, user) in the memory store, with each agent and the namespaces and entry counts under it (#1227). Use when you need to know which scope/agentId pairs already hold memory before calling memory_store, memory_retrieve or memory_search with scope; native Glob is wrong here because scopes are namespace prefixes inside .swarm/memory.db, not directories. Read-only. Pair with memory_list to see the entries themselves.',
    category: 'memory',
    inputSchema: {
      type: 'object',
      properties: {
        dbPath: { type: 'string', description: 'Explicit SQLite store to read; omit to use the MCP default (the native/AgentDB sibling).' },
      },
    },
    handler: async (input, context) => {
      const dbPath = resolveDbPathOption(input.dbPath, context);
      if (!dbPath) await ensureInitialized();
      const { listEntries } = await getMemoryFunctions();

      let listing: ListPage<{ namespace: string }>;
      try {
        listing = await collectAllEntries(listEntries, dbPath);
      } catch (error) {
        return { success: false, scopes: [], error: error instanceof Error ? error.message : 'Unknown error' };
      }
      // A failed listing is not an empty store (#4622).
      if (!listing.success) {
        return { success: false, scopes: [], error: listing.error || 'listEntries reported failure' };
      }

      // scope → agentId → namespace → entry count. Maps, not object literals,
      // so an agent or namespace named `__proto__` is counted, not assigned.
      const buckets = new Map<MemoryScope, Map<string, Map<string, number>>>(
        MEMORY_SCOPES.map((s) => [s, new Map()]),
      );
      let unscopedEntries = 0;
      for (const entry of listing.entries) {
        const parsed = parseScopedNamespace(String(entry.namespace ?? ''));
        if (!parsed) { unscopedEntries++; continue; }
        const agents = buckets.get(parsed.scope)!;
        if (!agents.has(parsed.agentId)) agents.set(parsed.agentId, new Map());
        const namespaces = agents.get(parsed.agentId)!;
        namespaces.set(parsed.namespace, (namespaces.get(parsed.namespace) ?? 0) + 1);
      }

      const scopes = MEMORY_SCOPES.map((scope) => {
        const agents = [...buckets.get(scope)!.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([agentId, namespaces]) => ({
            agentId,
            namespaces: [...namespaces.entries()]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([namespace, entries]) => ({
                namespace,
                storedNamespace: `${SCOPED_NAMESPACE_PREFIX}:${scope}:${agentId}:${namespace}`,
                entries,
              })),
          }));
        const entries = agents.reduce((n, a) => n + a.namespaces.reduce((m, ns) => m + ns.entries, 0), 0);
        return { scope, agents, entries };
      });

      return {
        success: true,
        prefix: `${SCOPED_NAMESPACE_PREFIX}:<scope>:<agentId>:<namespace>`,
        scopes,
        unscopedEntries,
        totalEntries: listing.total,
      };
    },
  },
];
