/**
 * V3 Memory Initializer
 * Properly initializes the memory database with sql.js (WASM SQLite)
 * Includes pattern tables, vector embeddings, migration state tracking
 *
 * ADR-053: Routes through ControllerRegistry → AgentDB v3 when available,
 * falls back to raw sql.js for backwards compatibility.
 *
 * @module v3/cli/memory-initializer
 */
import type { AppendCondition } from './append-conditions.js';

import { loadBetterSqlite3 } from './shared-sqlite.js';
import { resolveMemoryRoot } from './memory-root.js';
import { getProjectRoot } from '../services/project-root.js';
import { DEFAULT_SEARCH_THRESHOLD } from './search-defaults.js';
import { liveMemoryRowSql } from './live-memory-row.js';
import { encodeEmbeddingQ8, MAX_LIST_EMBEDDINGS, type EmbeddingQ8 } from './embedding-q8.js';
import * as fs from 'fs';
import * as path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { readFileMaybeEncrypted, resolveDbWriteTarget, writeDbImagePreservingFormat, writeFileAtomic, writeFileRestricted } from '../fs-secure.js';
import {
  _resetEmbeddingConfigCache,
  DEFAULT_EMBEDDING_DIMENSION,
  canUseBundledMiniLm,
  resolveEffectiveEmbeddingConfig,
  resolveEmbeddingConfig,
} from './embedding-config.js';
import { restoreMemoryDbFromBackup } from '../services/memory-backup.js';
import { validateIdentifier } from '../mcp-tools/validate-input.js';
import { resolveModelCacheDir } from './model-cache-dir.js';
import { prefetchModelWeights } from './model-prefetch.js';
import { classifyTransformersImportError } from './onnx-platform.js';

/**
 * ADR-323 — typed memory provenance. Distinguishes WHO/WHAT wrote a memory
 * entry (a user's stated claim vs an agent's own output vs a tool result vs
 * a raw system observation) so retrieval can filter by trust level instead
 * of treating every entry in a shared namespace as equally authoritative.
 * `unknown` is the backward-compatible default for entries written before
 * this field existed, and for callers that don't pass one.
 */
export const PROVENANCE_TYPES = [
  'user_claim',
  'agent_output',
  'system_observation',
  'tool_result',
  'unknown',
] as const;
export type ProvenanceType = (typeof PROVENANCE_TYPES)[number];

export function isValidProvenanceType(value: unknown): value is ProvenanceType {
  return typeof value === 'string' && (PROVENANCE_TYPES as readonly string[]).includes(value);
}

/**
 * #2356 — cached, synchronous capability probe for @ruvector/core. `getHNSWStatus`
 * is sync and is called by `neural status` in a fresh process that never warms
 * the lazy HNSW singleton, so reporting availability off the warm singleton
 * alone produced a false "Not loaded — @ruvector/core not available" even when
 * the package is installed and exposes VectorDb. Resolving the module (without
 * importing/initializing it) is a faithful, cheap availability signal.
 */
let _ruvectorCoreResolvable: boolean | undefined;
function isRuvectorCoreResolvable(): boolean {
  if (_ruvectorCoreResolvable !== undefined) return _ruvectorCoreResolvable;
  try {
    const req = createRequire(import.meta.url);
    req.resolve('@ruvector/core');
    _ruvectorCoreResolvable = true;
  } catch {
    _ruvectorCoreResolvable = false;
  }
  return _ruvectorCoreResolvable;
}

/**
 * #2735 / #3161 — before a whole-image sql.js read-modify-persist (export() +
 * rename over the live database path), refuse if a native (better-sqlite3)
 * WAL connection is actually LIVE. `-wal`/`-shm` sidecar presence alone is
 * not proof of that: #3161 found `ruflo doctor`'s readonly diagnostic
 * connections leave orphaned sidecars behind after a plain `.close()` (WAL
 * mode does not checkpoint on close unless the closing connection was the
 * last holder in a state that triggers one), permanently blocking every
 * later write in that project.
 *
 * Liveness is probed in two steps, because a single `wal_checkpoint`
 * busy-check is not sufficient on its own:
 *
 *  1. Open our own probe connection and run `PRAGMA wal_checkpoint(TRUNCATE)`.
 *     `busy !== 0` means another connection genuinely holds a lock blocking
 *     the checkpoint RIGHT NOW (an open transaction) — unsafe, refuse
 *     immediately. This also truncates a genuinely-orphaned WAL as a side
 *     effect.
 *  2. If `busy === 0`, close our probe connection and re-check whether the
 *     sidecars are still on disk. SQLite only deletes `-wal`/`-shm` when the
 *     LAST connection to the database closes. If nothing else is attached,
 *     OUR close is that last close and the sidecars vanish — safe, proceed.
 *     If they are still present after our own close, some OTHER connection
 *     is still attached (even idle, holding no lock — e.g. a foreign native
 *     handle that already finished its last statement), so step 1's
 *     busy-check alone would have missed it. Refuse.
 *
 * Step 2 is what makes this safe against an idle-but-attached native
 * connection (an open handle holding no lock does not block checkpointing,
 * so step 1 alone would report "safe" even though a real holder is still
 * attached) without resorting to platform-specific process scanning.
 *
 * The common case (no sidecars at all) stays a couple of cheap `existsSync`
 * calls — a DB connection is only opened when a sidecar is actually present
 * to investigate.
 *
 * This is still a scoped-down version of the fuller "scan live process
 * holders" design discussed in #2735: it does not close the narrow
 * assess-then-write race (a native opener could still attach in the gap
 * between this check and the write), but it directly closes the
 * demonstrated corruption mechanism — a whole-image write proceeding while
 * an ALREADY-OPEN native connection genuinely holds the file — with no
 * platform-specific process scanning. Fails closed (treats any probe error
 * as "unsafe") because this is a safety gate, not a best-effort probe.
 */
async function hasNativeWalSidecars(dbPath: string): Promise<boolean> {
  try {
    if (!fs.existsSync(`${dbPath}-wal`) && !fs.existsSync(`${dbPath}-shm`)) {
      return false;
    }
  } catch {
    return true;
  }

  let db: { pragma(sql: string): unknown; close(): void } | undefined;
  try {
    const Database = await loadBetterSqlite3();
    const opened = new Database(dbPath);
    db = opened;
    // Report busy immediately instead of retrying for the driver's default
    // (multi-second) busy_timeout — a live holder's checkpoint-blocking
    // lock is a steady-state fact at probe time, not a transient we should
    // wait out, and this is a safety gate on a hot write path.
    opened.pragma('busy_timeout = 0');
    const [{ busy }] = opened.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (busy !== 0) return true;
  } catch {
    return true;
  } finally {
    try {
      db?.close();
    } catch {
      // best-effort
    }
  }

  // Nothing was mid-transaction at probe time, and our own (now-closed)
  // probe connection just truncated the WAL. If the sidecars are still
  // here, another connection is still attached and kept them alive through
  // our close.
  try {
    return fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`);
  } catch {
    return true;
  }
}

/**
 * #3397 — this process's own graph-edge-writer handle keeps -wal/-shm on disk
 * between its idle-release ticks. Release (checkpoint + close) it before the
 * #2735 guard runs, so the guard only sees sidecars some OTHER native
 * connection is holding. The guard itself is unchanged: even a same-process
 * open WAL connection makes a whole-image sql.js write unsafe until its WAL
 * has been checkpointed, which is exactly what releasing does.
 */
async function releaseOwnNativeHandle(dbPath: string): Promise<void> {
  try {
    const { releaseBridgeDb } = await import('./graph-edge-writer.js');
    releaseBridgeDb(dbPath);
  } catch {
    // Writer module unavailable — nothing of ours to release; the guard decides.
  }
}

/**
 * #1854: previously every site that needed the memory directory hardcoded
 * `getMemoryRoot()`, so the documented config entry
 * points (`memory.persistPath` config field, `memory configure --path`,
 * `CLAUDE_FLOW_MEMORY_PATH` env var) all silently no-op'd. This helper
 * is the single source of truth — every `.swarm/memory.db` resolution in
 * this file flows through it.
 *
 * Precedence (highest → lowest):
 *   1. CLAUDE_FLOW_MEMORY_PATH env var (a relative value resolves against
 *      the project root)
 *   2. memory.persistPath / memory.path in claude-flow.config.json or
 *      .claude-flow/config.json at the project root
 *   3. Default: <project root>/.swarm
 *
 * #2633: "project root" is the nearest ancestor of process.cwd() carrying a
 * Ruflo marker (getProjectRoot: the walk the daemon uses since #2877, minus
 * home / filesystem roots),
 * so a shell that drifted into a subdirectory still opens the project's
 * memory DB instead of silently starting a new one. With no marker it is
 * process.cwd(), exactly as before.
 *
 * Cached per-process so repeated lookups are cheap; reset only by spawning
 * a fresh process (which is how config changes already propagate).
 */
let _memoryRootCache: string | undefined;
export function getMemoryRoot(): string {
  if (_memoryRootCache !== undefined) return _memoryRootCache;
  _memoryRootCache = resolveMemoryRoot(getProjectRoot());
  return _memoryRootCache;
}

/** For tests + the `memory configure` flow that mutates the config at runtime. */
export function _resetMemoryRootCache(): void {
  _memoryRootCache = undefined;
}

/**
 * #2105: Resolve the full path to the SQLite memory database.
 * Precedence (highest to lowest):
 *   1. cliFlag             - explicit --path flag passed by a subcommand
 *   2. CLAUDE_FLOW_DB_PATH - full file-path override (new in #2105)
 *   3. getMemoryRoot()/memory.db - directory from CLAUDE_FLOW_MEMORY_PATH /
 *                                  config / default cwd/.swarm
 */
export function resolveDbPath(cliFlag?: string): string {
  const trimmedFlag = cliFlag?.trim();
  if (trimmedFlag) {
    return trimmedFlag === ':memory:' ? ':memory:' : path.resolve(trimmedFlag);
  }
  const trimmedEnv = process.env.CLAUDE_FLOW_DB_PATH?.trim();
  if (trimmedEnv) {
    return trimmedEnv === ':memory:' ? ':memory:' : path.resolve(trimmedEnv);
  }
  return path.join(getMemoryRoot(), 'memory.db');
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let ancestor = resolved;
  const suffix: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(ancestor), ...suffix);
    } catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return resolved;
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

/**
 * Whether `dbPath` refers to the default CLI `memory.db` for the active memory
 * root (without an explicit single-store `CLAUDE_FLOW_DB_PATH` override).
 * Only writes targeting that default CLI store should mirror to the sibling
 * `agentdb-memory.db` or mutate the default in-process HNSW cache (#5314, #5536).
 */
export function isDefaultMemoryDbPath(dbPath?: string): boolean {
  if (!dbPath || dbPath === ':memory:') return false;
  if (process.env.CLAUDE_FLOW_DB_PATH && process.env.CLAUDE_FLOW_DB_PATH.trim().length > 0) {
    return false;
  }
  return canonicalizePath(dbPath) === canonicalizePath(path.join(getMemoryRoot(), 'memory.db'));
}

// #2652/#2120: legacy rows with NULL status predate soft-delete semantics and
// are active. Keep fallback retrieve/delete aligned with list and the native
// bridge instead of making a row visible to one command but not another.
const ACTIVE_MEMORY_ROW_SQL = `(status = 'active' OR status IS NULL)`;

// ADR-053: Lazy import of AgentDB v3 bridge
let _bridge: typeof import('./memory-bridge.js') | null | undefined;
async function getBridge(): Promise<typeof import('./memory-bridge.js') | null> {
  // #2120 — Allow callers to force the raw sql.js fallback path. The
  // ensureSchemaColumns backfill (NULL → 'active') lives in that
  // fallback, so smokes that verify legacy-DB migration semantics need a
  // way to bypass the bridge. Also useful when the bridge would hang on
  // network-bound init (Xenova model fetch) in offline CI.
  if (process.env.CLAUDE_FLOW_DISABLE_BRIDGE === '1') return null;
  if (_bridge === null) return null;
  if (_bridge) return _bridge;
  try {
    _bridge = await import('./memory-bridge.js');
    return _bridge;
  } catch {
    _bridge = null;
    return null;
  }
}

/**
 * #5725: when a call names no dbPath, the bridge's store is the default
 * AgentDB file. If that file exists but is not a SQLite database, the sql.js
 * fallback would silently switch to memory.db: reads look empty and saves go
 * to the wrong file. Return the refusal instead. A missing file (fresh
 * project), a locked but healthy file (#5659), an explicit dbPath, and a
 * CLAUDE_FLOW_DB_PATH that makes both stores the same file all fall back.
 */
function damagedDefaultStoreError(
  bridge: typeof import('./memory-bridge.js'),
  dbPath: string | undefined,
): string | null {
  if (dbPath !== undefined || typeof bridge.damagedDefaultAgentDbReason !== 'function') return null;
  const damaged = bridge.damagedDefaultAgentDbReason();
  if (!damaged) return null;
  const fallback = resolveDbPath();
  if (fallback === ':memory:' || canonicalizePath(fallback) === canonicalizePath(damaged.path)) return null;
  return `Memory store unavailable: ${damaged.reason}. Refusing to use ${fallback} instead, `
    + 'because entries saved over MCP are not there. Restore or move the damaged file, '
    + 'or pass dbPath to use another store.';
}

/**
 * #5726: mirror a row stored without a vector into the sibling AgentDB store
 * the MCP tools read. With a vector, addToHNSWIndex() carries the row.
 */
async function mirrorRowWithoutVector(
  id: string,
  entry: HNSWEntry,
  row: { tags: string[]; expiresAt: number | null },
  mirrorDbPath: string | undefined,
): Promise<void> {
  const bridge = await getBridge();
  if (!bridge || typeof bridge.bridgeAddEmbedding !== 'function') return;
  await bridge.bridgeAddEmbedding(id, [], { ...entry, ...row }, mirrorDbPath).catch(() => null);
}

/**
 * Build the WAL-sidecar refusal message, naming the bridge failure when one
 * was recorded.
 *
 * The refusal tells the operator to "restore the native better-sqlite3
 * bridge" but, on its own, gives them no way to discover why it is down —
 * and the usual cause is a latched init failure inside the bridge, not a
 * missing better-sqlite3. Appending the recorded reason turns an unactionable
 * message into a diagnosis.
 */
async function walRefusalError(operation: 'write' | 'read/write', bridgeDbPath?: string): Promise<string> {
  const base = 'memory database has an active native WAL connection '
    + '(found -wal/-shm sidecar files) — refusing an unsafe sql.js '
    + `whole-image ${operation}. Retry once the native writer completes, or `
    + 'restore the native better-sqlite3 bridge.';
  try {
    const bridge = await getBridge();
    const reason = bridge?.getBridgeFailureReason?.(bridgeDbPath);
    if (reason) return `${base} Bridge unavailable: ${reason}`;
  } catch {
    // Diagnostics must never mask the refusal they annotate.
  }
  return base;
}

/**
 * Enhanced schema with pattern confidence, temporal decay, versioning
 * Vector embeddings enabled for semantic search
 */
export const MEMORY_SCHEMA_V3 = `
-- RuFlo V3 Memory Database
-- Version: 3.0.0
-- Features: Pattern learning, vector embeddings, temporal decay, migration tracking

PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

-- ============================================
-- CORE MEMORY TABLES
-- ============================================

-- Memory entries (main storage)
CREATE TABLE IF NOT EXISTS memory_entries (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  namespace TEXT DEFAULT 'default',
  content TEXT NOT NULL,
  type TEXT DEFAULT 'semantic' CHECK(type IN ('semantic', 'episodic', 'procedural', 'working', 'pattern')),

  -- Vector embedding for semantic search (stored as JSON array)
  embedding TEXT,
  embedding_model TEXT DEFAULT 'local',
  embedding_dimensions INTEGER,

  -- Metadata
  tags TEXT, -- JSON array
  metadata TEXT, -- JSON object
  owner_id TEXT,

  -- ADR-323: who/what produced this entry — lets shared-namespace retrieval
  -- filter by trust level instead of conflating a user's stated claim with
  -- an agent's own output or a raw tool/system observation.
  provenance_type TEXT DEFAULT 'unknown' CHECK(provenance_type IN (
    'user_claim', 'agent_output', 'system_observation', 'tool_result', 'unknown'
  )),

  -- Timestamps
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  expires_at INTEGER,
  last_accessed_at INTEGER,

  -- Access tracking for hot/cold detection
  access_count INTEGER DEFAULT 0,

  -- Status
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'archived', 'deleted')),

  UNIQUE(namespace, key)
);

-- Indexes for memory entries
CREATE INDEX IF NOT EXISTS idx_memory_namespace ON memory_entries(namespace);
CREATE INDEX IF NOT EXISTS idx_memory_key ON memory_entries(key);
CREATE INDEX IF NOT EXISTS idx_memory_type ON memory_entries(type);
CREATE INDEX IF NOT EXISTS idx_memory_status ON memory_entries(status);
CREATE INDEX IF NOT EXISTS idx_memory_created ON memory_entries(created_at);
CREATE INDEX IF NOT EXISTS idx_memory_accessed ON memory_entries(last_accessed_at);
CREATE INDEX IF NOT EXISTS idx_memory_owner ON memory_entries(owner_id);

-- ============================================
-- PATTERN LEARNING TABLES
-- ============================================

-- Learned patterns with confidence scoring and versioning
CREATE TABLE IF NOT EXISTS patterns (
  id TEXT PRIMARY KEY,

  -- Pattern identification
  name TEXT NOT NULL,
  pattern_type TEXT NOT NULL CHECK(pattern_type IN (
    'task-routing', 'error-recovery', 'optimization', 'learning',
    'coordination', 'prediction', 'code-pattern', 'workflow'
  )),

  -- Pattern definition
  condition TEXT NOT NULL, -- Regex or semantic match
  action TEXT NOT NULL, -- What to do when pattern matches
  description TEXT,

  -- Confidence scoring (0.0 - 1.0)
  confidence REAL DEFAULT 0.5,
  success_count INTEGER DEFAULT 0,
  failure_count INTEGER DEFAULT 0,

  -- Temporal decay
  decay_rate REAL DEFAULT 0.01, -- How fast confidence decays
  half_life_days INTEGER DEFAULT 30, -- Days until confidence halves without use

  -- Vector embedding for semantic pattern matching
  embedding TEXT,
  embedding_dimensions INTEGER,

  -- Versioning
  version INTEGER DEFAULT 1,
  parent_id TEXT REFERENCES patterns(id),

  -- Metadata
  tags TEXT, -- JSON array
  metadata TEXT, -- JSON object
  source TEXT, -- Where the pattern was learned from

  -- Timestamps
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  last_matched_at INTEGER,
  last_success_at INTEGER,
  last_failure_at INTEGER,

  -- Status
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'archived', 'deprecated', 'experimental'))
);

-- Indexes for patterns
CREATE INDEX IF NOT EXISTS idx_patterns_type ON patterns(pattern_type);
CREATE INDEX IF NOT EXISTS idx_patterns_confidence ON patterns(confidence DESC);
CREATE INDEX IF NOT EXISTS idx_patterns_status ON patterns(status);
CREATE INDEX IF NOT EXISTS idx_patterns_last_matched ON patterns(last_matched_at);

-- Pattern evolution history (for versioning)
CREATE TABLE IF NOT EXISTS pattern_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern_id TEXT NOT NULL REFERENCES patterns(id),
  version INTEGER NOT NULL,

  -- Snapshot of pattern state
  confidence REAL,
  success_count INTEGER,
  failure_count INTEGER,
  condition TEXT,
  action TEXT,

  -- What changed
  change_type TEXT CHECK(change_type IN ('created', 'updated', 'success', 'failure', 'decay', 'merged', 'split')),
  change_reason TEXT,

  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
);

CREATE INDEX IF NOT EXISTS idx_pattern_history_pattern ON pattern_history(pattern_id);

-- ============================================
-- LEARNING & TRAJECTORY TABLES
-- ============================================

-- Learning trajectories (SONA integration)
CREATE TABLE IF NOT EXISTS trajectories (
  id TEXT PRIMARY KEY,
  session_id TEXT,

  -- Trajectory state
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'completed', 'failed', 'abandoned')),
  verdict TEXT CHECK(verdict IN ('success', 'failure', 'partial', NULL)),

  -- Context
  task TEXT,
  context TEXT, -- JSON object

  -- Metrics
  total_steps INTEGER DEFAULT 0,
  total_reward REAL DEFAULT 0,

  -- Timestamps
  started_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  ended_at INTEGER,

  -- Reference to extracted pattern (if any)
  extracted_pattern_id TEXT REFERENCES patterns(id)
);

-- Trajectory steps
CREATE TABLE IF NOT EXISTS trajectory_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trajectory_id TEXT NOT NULL REFERENCES trajectories(id),
  step_number INTEGER NOT NULL,

  -- Step data
  action TEXT NOT NULL,
  observation TEXT,
  reward REAL DEFAULT 0,

  -- Metadata
  metadata TEXT, -- JSON object

  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
);

CREATE INDEX IF NOT EXISTS idx_steps_trajectory ON trajectory_steps(trajectory_id);

-- ============================================
-- MIGRATION STATE TRACKING
-- ============================================

-- Migration state (for resume capability)
CREATE TABLE IF NOT EXISTS migration_state (
  id TEXT PRIMARY KEY,
  migration_type TEXT NOT NULL, -- 'v2-to-v3', 'pattern', 'memory', etc.

  -- Progress tracking
  status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'in_progress', 'completed', 'failed', 'rolled_back')),
  total_items INTEGER DEFAULT 0,
  processed_items INTEGER DEFAULT 0,
  failed_items INTEGER DEFAULT 0,
  skipped_items INTEGER DEFAULT 0,

  -- Current position (for resume)
  current_batch INTEGER DEFAULT 0,
  last_processed_id TEXT,

  -- Source/destination info
  source_path TEXT,
  source_type TEXT,
  destination_path TEXT,

  -- Backup info
  backup_path TEXT,
  backup_created_at INTEGER,

  -- Error tracking
  last_error TEXT,
  errors TEXT, -- JSON array of errors

  -- Timestamps
  started_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
);

-- ============================================
-- SESSION MANAGEMENT
-- ============================================

-- Sessions for context persistence
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,

  -- Session state
  state TEXT NOT NULL, -- JSON object with full session state
  status TEXT DEFAULT 'active' CHECK(status IN ('active', 'paused', 'completed', 'expired')),

  -- Context
  project_path TEXT,
  branch TEXT,

  -- Metrics
  tasks_completed INTEGER DEFAULT 0,
  patterns_learned INTEGER DEFAULT 0,

  -- Timestamps
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  expires_at INTEGER
);

-- ============================================
-- VECTOR INDEX METADATA (for HNSW)
-- ============================================

-- Track HNSW index state
CREATE TABLE IF NOT EXISTS vector_indexes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,

  -- Index configuration
  dimensions INTEGER NOT NULL,
  metric TEXT DEFAULT 'cosine' CHECK(metric IN ('cosine', 'euclidean', 'dot')),

  -- HNSW parameters
  hnsw_m INTEGER DEFAULT 16,
  hnsw_ef_construction INTEGER DEFAULT 200,
  hnsw_ef_search INTEGER DEFAULT 100,

  -- Quantization
  quantization_type TEXT CHECK(quantization_type IN ('none', 'scalar', 'product')),
  quantization_bits INTEGER DEFAULT 8,

  -- Statistics
  total_vectors INTEGER DEFAULT 0,
  last_rebuild_at INTEGER,

  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
);

-- ============================================
-- GRAPH EDGES (ADR-130 Phase 1)
-- Unified knowledge graph backend — sql.js canonical store
-- ============================================

-- Unified graph edges table (ADR-130)
-- Node IDs use domain-prefixed format: {domain}:{uuid}
-- where domain in (mem, agent, task, entity, span, pattern)
CREATE TABLE IF NOT EXISTS graph_edges (
  id              TEXT PRIMARY KEY,          -- edge-{uuid}
  source_id       TEXT NOT NULL,             -- domain-prefixed node ID
  target_id       TEXT NOT NULL,             -- domain-prefixed node ID
  relation        TEXT NOT NULL,             -- e.g. "caused", "depends-on", "imports"
  weight          REAL DEFAULT 1.0,
  -- Temporal / reliability semantics (ADR-130 §"graph that forgets" property)
  confidence      REAL DEFAULT 1.0,          -- [0,1]; updated by JUDGE step
  decay_rate      REAL DEFAULT 0.0,          -- per-day exponential decay applied at read time
  last_reinforced TEXT,                      -- ISO-8601; set when CONSOLIDATE re-touches edge
  witness_id      TEXT,                      -- FK to verification/witness-fixes.json (ADR-103)
  -- Embedding storage: "inline:{base64}" | "vector_indexes:{id}" | NULL
  embedding_ref   TEXT,
  metadata        TEXT,                      -- JSON blob for plugin-specific fields
  created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_graph_edges_source    ON graph_edges (source_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_target    ON graph_edges (target_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_relation  ON graph_edges (relation);
CREATE INDEX IF NOT EXISTS idx_graph_edges_reinforced ON graph_edges (last_reinforced);

-- ============================================
-- SYSTEM METADATA
-- ============================================

CREATE TABLE IF NOT EXISTS metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
);
`;

// ============================================================================
// HNSW INDEX SINGLETON (150x faster vector search)
// Uses @ruvector/core from agentic-flow for WASM-accelerated HNSW
// ============================================================================

export interface HNSWEntry {
  id: string;
  key: string;
  namespace: string;
  content: string;
}

interface HNSWIndex {
  db: any;
  entries: Map<string, HNSWEntry>;
  dimensions: number;
  initialized: boolean;
}

let hnswIndex: HNSWIndex | null = null;
let hnswInitializing = false;

/**
 * Get or create the HNSW index singleton
 * Lazily initializes from SQLite data on first use
 */
export async function getHNSWIndex(options?: {
  dbPath?: string;
  dimensions?: number;
  forceRebuild?: boolean;
}): Promise<HNSWIndex | null> {
  const dimensions = options?.dimensions ?? 384;

  // Return existing index if already initialized
  if (hnswIndex?.initialized && !options?.forceRebuild) {
    return hnswIndex;
  }

  // Prevent concurrent initialization
  if (hnswInitializing) {
    // Wait for initialization to complete
    while (hnswInitializing) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return hnswIndex;
  }

  hnswInitializing = true;

  try {
    // Import @ruvector/core dynamically
    // Handle both ESM (default export) and CJS patterns
    const ruvectorModule = await import('@ruvector/core').catch(() => null);
    if (!ruvectorModule) {
      hnswInitializing = false;
      return null; // HNSW not available
    }

    // ESM returns { default: { VectorDb, ... } }, CJS returns { VectorDb, ... }
    const ruvectorCore = (ruvectorModule as any).default || ruvectorModule;
    if (!ruvectorCore?.VectorDb) {
      hnswInitializing = false;
      return null; // VectorDb not found
    }

    const { VectorDb } = ruvectorCore;

    // Persistent storage paths — resolve to absolute to survive CWD changes
    const swarmDir = getMemoryRoot();
    if (!fs.existsSync(swarmDir)) {
      fs.mkdirSync(swarmDir, { recursive: true });
    }
    const hnswPath = path.join(swarmDir, 'hnsw.index');
    const metadataPath = path.join(swarmDir, 'hnsw.metadata.json');
    const dbPath = options?.dbPath ? path.resolve(options.dbPath) : path.join(swarmDir, 'memory.db');

    // Create HNSW index with persistent storage
    // @ruvector/core uses string enum for distanceMetric: 'Cosine', 'Euclidean', 'DotProduct', 'Manhattan'
    const db = new VectorDb({
      dimensions,
      distanceMetric: 'Cosine',
      storagePath: hnswPath  // Persistent storage!
    } as any);

    // Load metadata (entry info) if exists. A forced rebuild starts from
    // SQLite instead: vectors left in the persisted index without metadata
    // cannot resolve into results.
    const entries = new Map<string, HNSWEntry>();
    if (!options?.forceRebuild && fs.existsSync(metadataPath)) {
      try {
        const metadataJson = fs.readFileSync(metadataPath, 'utf-8');
        const metadata = JSON.parse(metadataJson) as Array<[string, HNSWEntry]>;
        for (const [key, value] of metadata) {
          entries.set(key, value);
        }
      } catch {
        // Metadata load failed, will rebuild
      }
    }

    hnswIndex = {
      db,
      entries,
      dimensions,
      initialized: false
    };

    // Check if index already has data (from persistent storage)
    const existingLen = await db.len();
    if (!options?.forceRebuild && existingLen > 0 && entries.size > 0) {
      // Index loaded from disk, skip SQLite sync
      hnswIndex.initialized = true;
      hnswInitializing = false;
      return hnswIndex;
    }

    if (fs.existsSync(dbPath)) {
      try {
        const initSqlJs = (await import('sql.js')).default;
        const SQL = await initSqlJs();
        const fileBuffer = readFileMaybeEncrypted(dbPath, null);
        const sqlDb = new SQL.Database(fileBuffer);

        // Load entries with embeddings, newest first so the cap drops the
        // oldest rows rather than an arbitrary set.
        const result = sqlDb.exec(`
          SELECT id, key, namespace, content, embedding
          FROM memory_entries
          WHERE status = 'active' AND embedding IS NOT NULL
          ORDER BY updated_at DESC
          LIMIT 10000
        `);

        if (result[0]?.values) {
          for (const row of result[0].values) {
            const [id, key, ns, content, embeddingJson] = row as [string, string, string, string, string];
            if (embeddingJson) {
              try {
                const embedding = JSON.parse(embeddingJson) as number[];
                const vector = new Float32Array(embedding);

                await db.insert({
                  id: String(id),
                  vector
                });

                hnswIndex.entries.set(String(id), {
                  id: String(id),
                  key: key || String(id),
                  namespace: ns || 'default',
                  content: content || ''
                });
              } catch {
                // Skip invalid embeddings
              }
            }
          }
        }

        sqlDb.close();
        if (options?.forceRebuild) saveHNSWMetadata();
      } catch {
        // SQLite load failed, start with empty index
      }
    }

    hnswIndex.initialized = true;
    hnswInitializing = false;
    return hnswIndex;
  } catch {
    hnswInitializing = false;
    return null;
  }
}

/**
 * Save HNSW metadata to disk for persistence
 */
function saveHNSWMetadata(): void {
  if (!hnswIndex?.entries) return;

  try {
    const swarmDir = getMemoryRoot();
    const metadataPath = path.join(swarmDir, 'hnsw.metadata.json');
    const metadata = Array.from(hnswIndex.entries.entries());
    writeFileAtomic(metadataPath, Buffer.from(JSON.stringify(metadata), 'utf-8'));
  } catch (error) {
    // Metadata is best-effort, but persistence failures must be visible.
    console.warn(
      '[memory] Failed to save hnsw.metadata.json:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function removeHNSWEntriesByLogicalKey(
  entries: Map<string, HNSWEntry>,
  key: string,
  namespace: string,
): number {
  let removed = 0;
  for (const [id, entry] of entries) {
    if (entry.key === key && (entry.namespace ?? 'default') === namespace) {
      entries.delete(id);
      removed++;
    }
  }
  return removed;
}

function removeHNSWEntriesByKey(key: string, namespace: string): number {
  if (!hnswIndex?.entries) return 0;
  const removed = removeHNSWEntriesByLogicalKey(hnswIndex.entries, key, namespace);
  if (removed > 0) {
    saveHNSWMetadata();
    rebuildSearchIndex();
  }
  return removed;
}

/**
 * Remove HNSW metadata whose authoritative SQLite row is no longer active.
 * Persistent graph nodes may remain physically allocated, but without metadata
 * they cannot resolve into search results; the next rebuild repopulates only
 * active rows. Returns the number of searchable vectors invalidated.
 */
export async function reconcileHNSWIndex(dbPath?: string): Promise<number> {
  if (!hnswIndex?.entries) return 0;
  const effectivePath = dbPath
    ? path.resolve(dbPath)
    : path.join(getMemoryRoot(), 'memory.db');
  if (!fs.existsSync(effectivePath)) return 0;
  try {
    const initSqlJs = (await import('sql.js')).default;
    const SQL = await initSqlJs();
    const db = new SQL.Database(readFileMaybeEncrypted(effectivePath, null));
    const rows = db.exec(`SELECT id FROM memory_entries WHERE status = 'active'`);
    const active = new Set(
      (rows[0]?.values ?? []).map((row) => String(row[0])),
    );
    db.close();
    let removed = 0;
    for (const id of hnswIndex.entries.keys()) {
      if (!active.has(id)) {
        hnswIndex.entries.delete(id);
        removed++;
      }
    }
    if (removed > 0) {
      saveHNSWMetadata();
      rebuildSearchIndex();
    }
    return removed;
  } catch {
    return 0;
  }
}

/**
 * Add entry to HNSW index (with automatic persistence)
 */
export async function addToHNSWIndex(
  id: string,
  embedding: number[],
  entry: HNSWEntry,
  /** The stored row's tags and expiry, so the AgentDB mirror keeps them. */
  row?: { tags: string[]; expiresAt: number | null },
  /** Explicit database path to target instead of the default AgentDB store (#5536). */
  dbPath?: string,
): Promise<boolean> {
  // ADR-053: Try AgentDB v3 bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeAddEmbedding(id, embedding, { ...entry, ...row }, dbPath);
    if (bridgeResult === true) return true;
  }

  // The in-process HNSW cache indexes only the default store; an explicit
  // path pointing at another database must never mutate it (#5536).
  if (dbPath !== undefined && !isDefaultMemoryDbPath(dbPath)) {
    return false;
  }

  const index = await getHNSWIndex({ dimensions: embedding.length });
  if (!index) return false;

  try {
    const vector = new Float32Array(embedding);
    await index.db.insert({
      id,
      vector
    });
    index.entries.set(id, entry);

    // Save metadata for persistence (debounced would be better for high-volume)
    saveHNSWMetadata();
    return true;
  } catch {
    return false;
  }
}

/**
 * Search HNSW index (150x faster than brute-force)
 * Returns results sorted by similarity (highest first)
 */
export async function searchHNSWIndex(
  queryEmbedding: number[],
  options?: {
    k?: number;
    namespace?: string;
    /** #5065: search only an index already open in this process; never open or build one. */
    existingOnly?: boolean;
    /** #5665: explicit database path; skip the default-store singleton for other stores. */
    dbPath?: string;
  }
): Promise<Array<{ id: string; key: string; content: string; score: number; namespace: string }> | null> {
  if (options?.existingOnly && !hnswIndex?.initialized) return null;
  // ADR-053: Try AgentDB v3 bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeSearchBruteForceCosine(queryEmbedding, options);
    if (bridgeResult) return bridgeResult;
  }

  // The in-process HNSW cache indexes only the default store; an explicit
  // path pointing at another database must never read from it (#5665).
  if (options?.dbPath !== undefined && !isDefaultMemoryDbPath(options.dbPath)) {
    return null;
  }

  const index = await getHNSWIndex({ dimensions: queryEmbedding.length });
  if (!index) return null;

  try {
    const vector = new Float32Array(queryEmbedding);
    const k = options?.k ?? 10;

    // HNSW search returns results with cosine distance (lower = more similar)
    const results = await index.db.search({ vector, k: k * 2 }); // Get extra for filtering

    const filtered: Array<{ id: string; key: string; content: string; score: number; namespace: string }> = [];

    for (const result of results) {
      const entry = index.entries.get(result.id);
      if (!entry) continue;

      // Filter by namespace if specified
      if (options?.namespace && options.namespace !== 'all' && entry.namespace !== options.namespace) {
        continue;
      }

      // Convert cosine distance to similarity score (1 - distance)
      // Cosine distance from @ruvector/core: 0 = identical, 2 = opposite
      const score = 1 - (result.score / 2);

      filtered.push({
        id: entry.id.substring(0, 12),
        key: entry.key || entry.id.substring(0, 15),
        content: entry.content.substring(0, 60) + (entry.content.length > 60 ? '...' : ''),
        score,
        namespace: entry.namespace
      });

      if (filtered.length >= k) break;
    }

    // Sort by score descending (highest similarity first)
    filtered.sort((a, b) => b.score - a.score);

    return filtered;
  } catch {
    return null;
  }
}

/**
 * Get HNSW index status
 */
export function getHNSWStatus(): {
  available: boolean;
  initialized: boolean;
  entryCount: number;
  dimensions: number;
  algorithm: 'hnsw' | 'brute-force-cosine';
} {
  // #2922: this branch previously reported `available: true` whenever the
  // bridge was loaded, on the theory that "AgentDB v3 is HNSW-equivalent" —
  // but the bridge's actual search path (bridgeSearchBruteForceCosine, see
  // memory-bridge.ts) does a full-table SELECT + brute-force cosine loop and
  // never touches @ruvector/core or an HNSW index, regardless of whether
  // ruvector-core itself is installed. `available` here means "an HNSW
  // index is the one actually searched", matching what this function's own
  // name promises — that's false while the bridge is the active path, so
  // this no longer claims otherwise. Vector search itself still works via
  // the bridge; `algorithm` tells callers it's brute-force, not HNSW.
  //
  // #3228: this branch previously tested only that the bridge MODULE was
  // loaded. On Windows the module imports fine but `getRegistry()` returns
  // null behind the #3024 kill-switch, so every read/write actually goes to
  // the sql.js store while this function still reported the bridge as the
  // active path — `describeBackend()` then printed "sqlite (bridge, ...)"
  // for a store the bridge never touched. Gate on whether the bridge is
  // *permitted to be* the active path, not on whether the module resolved.
  // `shouldDisableNativeBridge()` is sync and a pure function of platform +
  // env, so it is a faithful discriminator here and needs no warm registry.
  if (_bridge && _bridge !== null && !_bridge.shouldDisableNativeBridge()) {
    return {
      available: false,
      initialized: false,
      entryCount: hnswIndex?.entries.size ?? 0,
      dimensions: hnswIndex?.dimensions ?? 384,
      algorithm: 'brute-force-cosine',
    };
  }

  // #2356: `available` now reflects real capability (index already loaded OR
  // @ruvector/core installed and resolvable), not merely whether the lazy
  // singleton happens to be warm in this process. `initialized` still reports
  // whether the in-process index is actually loaded, so callers can tell
  // "installed but not yet loaded" apart from "loaded".
  return {
    available: hnswIndex !== null || isRuvectorCoreResolvable(),
    initialized: hnswIndex?.initialized ?? false,
    entryCount: hnswIndex?.entries.size ?? 0,
    dimensions: hnswIndex?.dimensions ?? 384,
    algorithm: 'hnsw',
  };
}

/**
 * Clear the HNSW index (for rebuilding)
 */
export function clearHNSWIndex(): void {
  hnswIndex = null;
}

/**
 * Invalidate the in-memory HNSW cache so the next search rebuilds from DB.
 * Call this after deleting entries that had embeddings to prevent ghost
 * vectors from appearing in search results.
 */
export function rebuildSearchIndex(): void {
  hnswIndex = null;
  hnswInitializing = false;
}

// ============================================================================
// INT8 VECTOR QUANTIZATION (4x memory reduction)
// ============================================================================

/**
 * Quantize a Float32 embedding to Int8 (4x memory reduction)
 * Uses symmetric quantization with scale factor stored per-vector
 *
 * @param embedding - Float32 embedding array
 * @returns Quantized Int8 array with scale factor
 */
export function quantizeInt8(embedding: number[] | Float32Array): {
  quantized: Int8Array;
  scale: number;
  zeroPoint: number;
} {
  const arr = embedding instanceof Float32Array ? embedding : new Float32Array(embedding);

  // Find min/max for symmetric quantization
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] < min) min = arr[i];
    if (arr[i] > max) max = arr[i];
  }

  // Symmetric quantization: scale = max(|min|, |max|) / 127
  const absMax = Math.max(Math.abs(min), Math.abs(max));
  const scale = absMax / 127 || 1e-10; // Avoid division by zero
  const zeroPoint = 0; // Symmetric quantization

  // Quantize
  const quantized = new Int8Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    // Clamp to [-127, 127] to leave room for potential rounding
    const q = Math.round(arr[i] / scale);
    quantized[i] = Math.max(-127, Math.min(127, q));
  }

  return { quantized, scale, zeroPoint };
}

/**
 * Dequantize Int8 back to Float32
 *
 * @param quantized - Int8 quantized array
 * @param scale - Scale factor from quantization
 * @param zeroPoint - Zero point (usually 0 for symmetric)
 * @returns Float32Array
 */
export function dequantizeInt8(
  quantized: Int8Array,
  scale: number,
  zeroPoint: number = 0
): Float32Array {
  const result = new Float32Array(quantized.length);
  for (let i = 0; i < quantized.length; i++) {
    result[i] = (quantized[i] - zeroPoint) * scale;
  }
  return result;
}

/**
 * Compute cosine similarity between quantized vectors
 * Faster than dequantizing first
 */
export function quantizedCosineSim(
  a: Int8Array, aScale: number,
  b: Int8Array, bScale: number
): number {
  if (a.length !== b.length) return 0;

  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  // Scales cancel out in cosine similarity for normalized vectors
  const mag = Math.sqrt(normA * normB);
  return mag === 0 ? 0 : dot / mag;
}

/**
 * Get quantization statistics for an embedding
 */
export function getQuantizationStats(embedding: number[] | Float32Array): {
  originalBytes: number;
  quantizedBytes: number;
  compressionRatio: number;
} {
  const len = embedding.length;
  const originalBytes = len * 4; // Float32 = 4 bytes
  const quantizedBytes = len + 8; // Int8 = 1 byte + 8 bytes for scale/zeroPoint
  const compressionRatio = originalBytes / quantizedBytes;

  return { originalBytes, quantizedBytes, compressionRatio };
}

// ============================================================================
// FLASH ATTENTION-STYLE BATCH OPERATIONS (V8-Optimized)
// ============================================================================

/**
 * Batch cosine similarity - compute query against multiple vectors
 * Optimized for V8 JIT with typed arrays
 * ~50μs per 1000 vectors (384-dim)
 */
export function batchCosineSim(
  query: Float32Array | number[],
  vectors: (Float32Array | number[])[],
): Float32Array {
  const n = vectors.length;
  const scores = new Float32Array(n);

  if (n === 0 || query.length === 0) return scores;

  // Pre-compute query norm
  let queryNorm = 0;
  for (let i = 0; i < query.length; i++) {
    queryNorm += query[i] * query[i];
  }
  queryNorm = Math.sqrt(queryNorm);
  if (queryNorm === 0) return scores;

  // Compute similarities
  for (let v = 0; v < n; v++) {
    const vec = vectors[v];
    const len = Math.min(query.length, vec.length);
    let dot = 0, vecNorm = 0;

    for (let i = 0; i < len; i++) {
      dot += query[i] * vec[i];
      vecNorm += vec[i] * vec[i];
    }

    vecNorm = Math.sqrt(vecNorm);
    scores[v] = vecNorm === 0 ? 0 : dot / (queryNorm * vecNorm);
  }

  return scores;
}

/**
 * Softmax normalization for attention scores
 * Numerically stable implementation
 */
export function softmaxAttention(scores: Float32Array, temperature: number = 1.0): Float32Array {
  const n = scores.length;
  const result = new Float32Array(n);
  if (n === 0) return result;

  // Find max for numerical stability
  let max = scores[0];
  for (let i = 1; i < n; i++) {
    if (scores[i] > max) max = scores[i];
  }

  // Compute exp and sum
  let sum = 0;
  for (let i = 0; i < n; i++) {
    result[i] = Math.exp((scores[i] - max) / temperature);
    sum += result[i];
  }

  // Normalize
  if (sum > 0) {
    for (let i = 0; i < n; i++) {
      result[i] /= sum;
    }
  }

  return result;
}

/**
 * Top-K selection with partial sort (O(n + k log k))
 * More efficient than full sort for small k
 */
export function topKIndices(scores: Float32Array, k: number): number[] {
  const n = scores.length;
  if (k >= n) {
    // Return all indices sorted by score
    return Array.from({ length: n }, (_, i) => i)
      .sort((a, b) => scores[b] - scores[a]);
  }

  // Build min-heap of size k
  const heap: { idx: number; score: number }[] = [];

  for (let i = 0; i < n; i++) {
    if (heap.length < k) {
      heap.push({ idx: i, score: scores[i] });
      // Bubble up
      let j = heap.length - 1;
      while (j > 0) {
        const parent = Math.floor((j - 1) / 2);
        if (heap[j].score < heap[parent].score) {
          [heap[j], heap[parent]] = [heap[parent], heap[j]];
          j = parent;
        } else break;
      }
    } else if (scores[i] > heap[0].score) {
      // Replace min and heapify down
      heap[0] = { idx: i, score: scores[i] };
      let j = 0;
      while (true) {
        const left = 2 * j + 1, right = 2 * j + 2;
        let smallest = j;
        if (left < k && heap[left].score < heap[smallest].score) smallest = left;
        if (right < k && heap[right].score < heap[smallest].score) smallest = right;
        if (smallest === j) break;
        [heap[j], heap[smallest]] = [heap[smallest], heap[j]];
        j = smallest;
      }
    }
  }

  // Extract and sort descending
  return heap.sort((a, b) => b.score - a.score).map(h => h.idx);
}

/**
 * Flash Attention-style search
 * Combines batch similarity, softmax, and top-k in one pass
 * Returns indices and attention weights
 */
export function flashAttentionSearch(
  query: Float32Array | number[],
  vectors: (Float32Array | number[])[],
  options: {
    k?: number;
    temperature?: number;
    threshold?: number;
  } = {}
): { indices: number[]; scores: Float32Array; weights: Float32Array } {
  const { k = 10, temperature = 1.0, threshold = 0 } = options;

  // Compute batch similarity
  const scores = batchCosineSim(query, vectors);

  // Get top-k indices
  const indices = topKIndices(scores, k);

  // Filter by threshold
  const filtered = indices.filter(i => scores[i] >= threshold);

  // Extract scores for filtered results
  const topScores = new Float32Array(filtered.length);
  for (let i = 0; i < filtered.length; i++) {
    topScores[i] = scores[filtered[i]];
  }

  // Compute attention weights (softmax over top-k)
  const weights = softmaxAttention(topScores, temperature);

  return { indices: filtered, scores: topScores, weights };
}

// ============================================================================
// METADATA AND INITIALIZATION
// ============================================================================

/**
 * Initial metadata to insert after schema creation
 */
export function getInitialMetadata(backend: string, dimension: number = DEFAULT_EMBEDDING_DIMENSION): string {
  return `
INSERT OR REPLACE INTO metadata (key, value) VALUES
  ('schema_version', '3.0.0'),
  ('backend', '${backend}'),
  ('created_at', '${new Date().toISOString()}'),
  ('sql_js', 'true'),
  ('vector_embeddings', 'enabled'),
  ('pattern_learning', 'enabled'),
  ('temporal_decay', 'enabled'),
  ('hnsw_indexing', 'enabled');

-- Create default vector index configuration. Dimension matches the
-- configured embedding model (#2305; default Xenova/all-MiniLM-L6-v2,
-- 384-dim); HNSW rejects inserts whose dim does not match this row, so a
-- mismatch here breaks every memory_store --vector and memory_search (#1947).
INSERT OR IGNORE INTO vector_indexes (id, name, dimensions) VALUES
  ('default', 'default', ${dimension}),
  ('patterns', 'patterns', ${dimension});
`;
}

/**
 * Memory initialization result
 */
export interface MemoryInitResult {
  success: boolean;
  /**
   * #1791.6 — set when an existing database was found and `force` was not
   * passed. The call is treated as a successful no-op rather than an error.
   */
  alreadyExists?: boolean;
  backend: string;
  dbPath: string;
  schemaVersion: string;
  tablesCreated: string[];
  indexesCreated: string[];
  features: {
    vectorEmbeddings: boolean;
    patternLearning: boolean;
    temporalDecay: boolean;
    hnswIndexing: boolean;
    migrationTracking: boolean;
  };
  /** ADR-053: Controllers activated via ControllerRegistry */
  controllers?: {
    activated: string[];
    failed: string[];
    initTimeMs: number;
  };
  error?: string;
}

// Required columns that may be missing in older schemas
// Issue #977: 'type' column was missing from this list, causing store failures on older DBs
const MEMORY_ENTRY_COLUMNS: ReadonlyArray<{ name: string; definition: string }> = [
  { name: 'content', definition: "content TEXT DEFAULT ''" },
  { name: 'type', definition: "type TEXT DEFAULT 'semantic'" },
  { name: 'embedding', definition: 'embedding TEXT' },
  { name: 'embedding_model', definition: "embedding_model TEXT DEFAULT 'local'" },
  { name: 'embedding_dimensions', definition: 'embedding_dimensions INTEGER' },
  { name: 'tags', definition: 'tags TEXT' },
  { name: 'metadata', definition: 'metadata TEXT' },
  { name: 'owner_id', definition: 'owner_id TEXT' },
  { name: 'expires_at', definition: 'expires_at INTEGER' },
  { name: 'last_accessed_at', definition: 'last_accessed_at INTEGER' },
  { name: 'access_count', definition: 'access_count INTEGER DEFAULT 0' },
  { name: 'status', definition: "status TEXT DEFAULT 'active'" },
  // ADR-323: older DBs predate provenance typing entirely — backfilled
  // as 'unknown' via the DEFAULT, same convention as 'type'/'status'
  // above (no CHECK on the ALTER; enforcement happens in storeEntry()/
  // bridgeStoreEntry() so an invalid value gets a CLI-friendly error
  // instead of a raw SQLite constraint failure).
  { name: 'provenance_type', definition: "provenance_type TEXT DEFAULT 'unknown'" }
];

/**
 * #5065: why a read cannot serve this store without migrating it, or null when
 * it can. Loads the image and reads PRAGMA table_info only: no lock, no write.
 * The search and read-only list fallbacks call this instead of
 * ensureSchemaColumns, which locks and may ALTER/backfill.
 */
export async function readOnlySchemaError(dbPath: string): Promise<string | null> {
  const initSqlJs = (await import('sql.js')).default;
  const SQL = await initSqlJs();
  const db = new SQL.Database(readFileMaybeEncrypted(dbPath, null));
  try {
    const info = db.exec('PRAGMA table_info(memory_entries)');
    const existing = new Set(info[0]?.values?.map(row => row[1] as string) || []);
    if (existing.size === 0) return 'memory.db has no memory_entries table; this read does not create one';
    const missing = MEMORY_ENTRY_COLUMNS.map(c => c.name).filter(n => !existing.has(n));
    if (missing.length === 0) return null;
    return `memory.db schema is out of date (missing: ${missing.join(', ')}); this read does not migrate it. Any memory write (e.g. \`ruflo memory store\`) upgrades it.`;
  } finally {
    db.close();
  }
}

/**
 * Ensure memory_entries table has all required columns
 * Adds missing columns for older databases (e.g., 'content' column)
 */
export async function ensureSchemaColumns(dbPath: string, options: { encryptWrites?: boolean } = {}): Promise<{
  success: boolean;
  columnsAdded: string[];
  error?: string;
}> {
  const columnsAdded: string[] = [];

  try {
    if (!fs.existsSync(dbPath)) {
      return { success: true, columnsAdded: [] };
    }

    // #2878: the ALTER/backfill below is a whole-image read-modify-write like
    // every other mutator here. Reentrant, so the callers that run this from
    // inside their own critical section don't self-deadlock.
    return await withMemoryDbLock(dbPath, async () => {
      const initSqlJs = (await import('sql.js')).default;
      const SQL = await initSqlJs();

      const fileBuffer = readFileMaybeEncrypted(dbPath, null);
      const db = new SQL.Database(fileBuffer);

      // Get current columns in memory_entries
      const tableInfo = db.exec("PRAGMA table_info(memory_entries)");
      const existingColumns = new Set(
        tableInfo[0]?.values?.map(row => row[1] as string) || []
      );

      const requiredColumns = MEMORY_ENTRY_COLUMNS;

      let modified = false;
      for (const col of requiredColumns) {
        if (!existingColumns.has(col.name)) {
          try {
            db.run(`ALTER TABLE memory_entries ADD COLUMN ${col.definition}`);
            columnsAdded.push(col.name);
            modified = true;
          } catch (e) {
            // Column might already exist or other error - continue
          }
        }
      }

      // #2120 — Belt-and-suspenders backfill. `ALTER TABLE ADD COLUMN
      // status TEXT DEFAULT 'active'` should populate existing rows with
      // 'active' in modern SQLite, but: (a) some auto-memory bridge writes
      // happen via INSERT paths that pass an explicit NULL, (b) some
      // historical sql.js builds skipped the DEFAULT backfill, (c)
      // entries can be migrated in from older snapshots. After ensuring
      // the column exists, force-backfill any remaining NULL → 'active'.
      // Safe on already-correct DBs (0 rows updated).
      if (columnsAdded.includes('status') || existingColumns.has('status')) {
        try {
          db.run(`UPDATE memory_entries SET status = 'active' WHERE status IS NULL`);
          // #3918: only a backfill that changed rows dirties the image. Setting
          // this unconditionally rewrote every up-to-date store on each open (and,
          // with encryption at rest, with a fresh nonce, so the bytes changed too).
          if (db.getRowsModified() > 0) modified = true;
        } catch {
          /* table is read-only or doesn't exist — skip */
        }
      }

      if (modified) {
        // Save updated database
        const data = db.export();
        writeDbImagePreservingFormat(dbPath, data, { encrypt: options.encryptWrites ?? true });
      }

      db.close();
      return { success: true, columnsAdded };
    });
  } catch (error) {
    return {
      success: false,
      columnsAdded,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Check for legacy database installations and migrate if needed
 */
export async function checkAndMigrateLegacy(options: {
  dbPath: string;
  verbose?: boolean;
}): Promise<{
  needsMigration: boolean;
  legacyVersion?: string;
  legacyEntries?: number;
  migrated?: boolean;
  migratedCount?: number;
}> {
  const { dbPath, verbose = false } = options;

  // Check for legacy locations
  const legacyPaths = [
    path.join(process.cwd(), 'memory.db'),
    path.join(process.cwd(), '.claude/memory.db'),
    path.join(process.cwd(), 'data/memory.db'),
    path.join(process.cwd(), '.claude-flow/memory.db')
  ];

  for (const legacyPath of legacyPaths) {
    if (fs.existsSync(legacyPath) && legacyPath !== dbPath) {
      try {
        const initSqlJs = (await import('sql.js')).default;
        const SQL = await initSqlJs();

        const legacyBuffer = fs.readFileSync(legacyPath);
        const legacyDb = new SQL.Database(legacyBuffer);

        // Check if it has data
        const countResult = legacyDb.exec('SELECT COUNT(*) FROM memory_entries');
        const count = countResult[0]?.values[0]?.[0] as number || 0;

        // Get version if available
        let version = 'unknown';
        try {
          const versionResult = legacyDb.exec("SELECT value FROM metadata WHERE key='schema_version'");
          version = versionResult[0]?.values[0]?.[0] as string || 'unknown';
        } catch { /* no metadata table */ }

        legacyDb.close();

        if (count > 0) {
          return {
            needsMigration: true,
            legacyVersion: version,
            legacyEntries: count
          };
        }
      } catch {
        // Not a valid SQLite database, skip
      }
    }
  }

  return { needsMigration: false };
}

/**
 * ADR-053: Activate ControllerRegistry so AgentDB v3 controllers
 * (ReasoningBank, SkillLibrary, ExplainableRecall, etc.) are instantiated.
 *
 * Uses the memory-bridge's getControllerRegistry() which lazily creates
 * a singleton ControllerRegistry. Deliberately called with NO dbPath so the
 * bridge resolves its own dedicated file via `getAgentDbPath()` — the same
 * resolution every other bridge call (bridgeStoreEntry, bridgeGetEntry, ...)
 * uses when it omits `dbPath`. After this call, all enabled controllers are
 * ready for immediate use.
 *
 * #3155: this used to be called with the sql.js-facing `memory.db` path
 * (the one just written by the block above, via `resolveDbPath()`), which
 * seeded the process-wide ControllerRegistry singleton with THAT file as
 * AgentDB's native better-sqlite3 database — instead of the dedicated
 * `agentdb-memory.db` sibling `getAgentDbPath()` exists specifically to
 * provide (#2786, so native better-sqlite3 doesn't hit a possibly-encrypted
 * `memory.db`). Because `initializeMemoryDatabase()` only reaches this call
 * on a database's FIRST-EVER init (the `#1791.6` already-exists branch above
 * returns early without activating anything), a bridge started against a
 * brand-new `.swarm/` directory would activate the registry against
 * `memory.db`, store/retrieve correctly for that process's lifetime, and
 * then a SUBSEQUENT process — where `.swarm/memory.db` already exists so
 * this init path is skipped — would have its first bridge call activate the
 * registry against `agentdb-memory.db` instead (via the `dbPath ||
 * getAgentDbPath()` fallback in memory-bridge.ts's `getRegistry()`), an
 * empty file that never received the earlier writes. Restarting the bridge
 * therefore silently lost read access to everything it had written, with no
 * error anywhere. Passing no dbPath here makes both code paths agree on
 * `agentdb-memory.db` every time, regardless of init history.
 */
async function activateControllerRegistry(
  verbose?: boolean,
): Promise<{ activated: string[]; failed: string[]; initTimeMs: number }> {
  const startTime = performance.now();
  const activated: string[] = [];
  const failed: string[] = [];

  try {
    const bridge = await getBridge();
    if (!bridge) {
      return { activated, failed, initTimeMs: performance.now() - startTime };
    }

    const controllers = await bridge.bridgeListControllers();
    if (!controllers) {
      return { activated, failed, initTimeMs: performance.now() - startTime };
    }

    // Collect controller status from the registry
    if (controllers) {
      for (const ctrl of controllers) {
        if (ctrl.enabled) {
          activated.push(ctrl.name);
        } else {
          failed.push(ctrl.name);
        }
      }
    }

    if (verbose && activated.length > 0) {
      console.log(`ControllerRegistry: ${activated.length} controllers activated`);
    }
  } catch {
    // ControllerRegistry activation is best-effort
  }

  return { activated, failed, initTimeMs: performance.now() - startTime };
}

/**
 * Self-heal an EXISTING memory database that is missing the `vector_indexes`
 * table or per-namespace rows.
 *
 * Why this exists: fresh installs create `vector_indexes` + seed rows, but a
 * DB written by an older CLI or by agentdb directly may have thousands of
 * embedded rows in `memory_entries` and NO `vector_indexes` table at all.
 * Two things break as a result:
 *   1. The statusline's vector count read collapsed to `0` (the count query
 *      referenced the missing table and failed whole — now split, but the
 *      HNSW flag still needs the table).
 *   2. #1941 — `memory_search` routes per namespace via `vector_indexes`; a
 *      namespace with no row returns 0 results even when entries exist.
 *
 * This is idempotent and conservative:
 *   - Does NOTHING (no writes) when the table already exists and every embedded
 *     namespace already has a row — the common already-healed path, hit on
 *     every MCP start, must not write to the live DB unnecessarily.
 *   - Before ANY write, runs `PRAGMA quick_check`; if the DB reports structural
 *     corruption it SKIPS the repair entirely (returns `corrupt:true`) rather
 *     than writing into a malformed btree and risking making it worse. The
 *     caller/user should recover via `sqlite3 old.db .recover | sqlite3 new.db`.
 *   - Does NOT checkpoint. mode=ro readers already see committed WAL frames, and
 *     forcing a checkpoint on a DB with a torn WAL could persist latent damage.
 *
 * When a repair IS needed and the DB is healthy: creates the table if absent,
 * seeds the fresh-install default rows, and backfills an accurate
 * `total_vectors` per namespace. Runs on the existing-DB path of
 * `initializeMemoryDatabase` (MCP start / `memory init`) and from `ruflo init`.
 *
 * Uses better-sqlite3 (WAL-safe, native). If the native module is unavailable
 * it is a silent no-op — the split statusline query already prevents the count
 * from zeroing; only the HNSW flag and namespace routing stay degraded.
 */
/**
 * Auto-recover a structurally-corrupt memory DB into a clean one, universally
 * (better-sqlite3 only — no dependency on the external `sqlite3` CLI, which is
 * absent on many npx hosts). Safe by construction:
 *   1. Confirms corruption (quick_check) — no-op on a healthy DB.
 *   2. Acquires an EXCLUSIVE lock (BEGIN IMMEDIATE). If another process is
 *      writing, it SKIPS (returns reason:'writer-active') rather than racing a
 *      writer and losing its in-flight writes — the mistake that must not recur.
 *   3. Rebuilds a fresh DB table-by-table (schema + rows), skipping any single
 *      table whose pages won't scan so one bad table can't abort the whole
 *      rebuild.
 *   4. VERIFIES the rebuild (integrity_check == ok AND recovered
 *      memory_entries count >= the readable source count) BEFORE touching the
 *      original.
 *   5. Backs up the corrupt DB to `<db>.corrupt-<ts>.bak`, then atomically
 *      renames the verified rebuild into place and drops stale -wal/-shm.
 * On any failure the original + backup are left intact — never destructive.
 */
export async function recoverMemoryDatabase(
  dbPath: string,
  opts: { verbose?: boolean } = {},
): Promise<{ recovered: boolean; backupPath?: string; rows?: number; reason?: string; restoredFromBackup?: boolean; from?: string; restoreReason?: string }> {
  if (!dbPath || !fs.existsSync(dbPath)) return { recovered: false, reason: 'no-db' };

  // Fallback for when the in-place rebuild can't produce a verified DB (issue
  // #2584): rebuild-from-corrupt salvages nothing when the damage is total, so
  // restore the newest integrity-ok backup instead of leaving the store dead.
  const restoreFromBackup = async (reason: string) => {
    const r = await restoreMemoryDbFromBackup(dbPath, { verbose: opts.verbose });
    if (r.restored) {
      return { recovered: true, restoredFromBackup: true, backupPath: r.corruptBackupPath, rows: r.rows, from: r.from };
    }
    return { recovered: false, reason, restoreReason: r.skipped };
  };

  let Database: any;
  try {
    // Module name behind a variable so TS does not statically resolve the
    // optional native dep's types at build time (CI may not install them).
    // #3693: same better-sqlite3 identity as AgentDB (see shared-sqlite.ts).
    Database = await loadBetterSqlite3();
  } catch {
    return await restoreFromBackup('no-native');
  }

  const ts = Date.now();
  const tmpPath = `${dbPath}.recovering-${ts}`;
  const bakPath = `${dbPath}.corrupt-${ts}.bak`;
  let src: any;
  let dst: any;

  try {
    src = new Database(dbPath, { timeout: 1500 });

    // Confirm corruption — never rewrite a healthy DB.
    const qc = src.prepare('PRAGMA quick_check(1)').get() as Record<string, string> | undefined;
    const qcVal = qc ? String(Object.values(qc)[0] ?? '') : '';
    if (qcVal.toLowerCase() === 'ok') { src.close(); return { recovered: false, reason: 'not-corrupt' }; }

    // Exclusive-writer guard: acquire the write lock. If busy, another process
    // is writing — do NOT race it. Reading within this txn is still allowed.
    try {
      src.exec('BEGIN IMMEDIATE');
    } catch {
      src.close();
      return { recovered: false, reason: 'writer-active' };
    }

    let srcRows = 0;
    try { srcRows = (src.prepare('SELECT COUNT(*) AS c FROM memory_entries').get() as { c: number })?.c ?? 0; } catch { /* unreadable */ }

    try { fs.rmSync(tmpPath, { force: true }); } catch { /* fresh */ }
    dst = new Database(tmpPath);

    // Copy schema: tables first (so data can be inserted), then indexes/triggers.
    const objects = src
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ type: string; name: string; sql: string }>;
    const tables = objects.filter(o => o.type === 'table');
    const others = objects.filter(o => o.type !== 'table');

    for (const t of tables) {
      try { dst.exec(t.sql); } catch { /* skip an untranslatable table def */ }
    }

    // Copy rows table-by-table; a table whose pages won't scan is skipped whole.
    let copiedEntries = 0;
    for (const t of tables) {
      try {
        const cols = (dst.prepare(`PRAGMA table_info("${t.name}")`).all() as Array<{ name: string }>).map(c => c.name);
        if (!cols.length) continue;
        const colList = cols.map(c => `"${c}"`).join(',');
        const placeholders = cols.map(() => '?').join(',');
        const insert = dst.prepare(`INSERT OR IGNORE INTO "${t.name}" (${colList}) VALUES (${placeholders})`);
        const rows = src.prepare(`SELECT ${colList} FROM "${t.name}"`).all() as Array<Record<string, unknown>>;
        const runAll = dst.transaction((rs: Array<Record<string, unknown>>) => {
          for (const r of rs) insert.run(cols.map(c => r[c] as any));
        });
        runAll(rows);
        if (t.name === 'memory_entries') copiedEntries = rows.length;
      } catch { /* skip a table whose data pages are unreadable */ }
    }

    for (const o of others) {
      try { dst.exec(o.sql); } catch { /* an index over corrupt data — non-fatal */ }
    }

    dst.close(); dst = null;
    try { src.exec('ROLLBACK'); } catch { /* ignore */ }
    src.close(); src = null;

    // Verify BEFORE touching the original.
    const check = new Database(tmpPath, { readonly: true });
    const integ = String(check.pragma('integrity_check', { simple: true }) ?? '');
    let dstRows = 0;
    try { dstRows = (check.prepare('SELECT COUNT(*) AS c FROM memory_entries').get() as { c: number })?.c ?? 0; } catch { /* */ }
    check.close();

    if (integ.toLowerCase() !== 'ok' || dstRows < srcRows) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* */ }
      if (opts.verbose) {
        console.log(`memory DB rebuild-in-place failed (integrity=${integ}, rows ${dstRows}/${srcRows}) — trying newest good backup`);
      }
      return await restoreFromBackup('verify-failed');
    }

    // Back up the corrupt DB, then atomically swap in the verified rebuild.
    fs.copyFileSync(dbPath, bakPath);
    fs.renameSync(tmpPath, dbPath);
    for (const s of ['-wal', '-shm']) { try { fs.rmSync(`${dbPath}${s}`, { force: true }); } catch { /* */ } }

    if (opts.verbose) {
      console.log(`memory DB auto-recovered: ${dstRows} rows, integrity ok. Corrupt original saved to ${bakPath}`);
    }
    return { recovered: true, backupPath: bakPath, rows: dstRows };
  } catch (e) {
    try { dst?.close(); } catch { /* */ }
    try { src?.exec('ROLLBACK'); } catch { /* */ }
    try { src?.close(); } catch { /* */ }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* */ }
    if (opts.verbose) console.log(`memory DB rebuild-in-place error (${(e as Error)?.message ?? e}) — trying newest good backup`);
    return await restoreFromBackup('error');
  }
}

export async function repairVectorIndexes(
  dbPath: string,
  opts: { verbose?: boolean; autoRecover?: boolean } = {},
): Promise<{ repaired: boolean; tableCreated: boolean; namespaces: string[]; corrupt?: boolean; recovered?: boolean; backupPath?: string }> {
  const res = { repaired: false, tableCreated: false, namespaces: [] as string[], corrupt: false };
  if (!dbPath || !fs.existsSync(dbPath)) return res;

  let Database: any;
  try {
    // Module name behind a variable so TS does not statically resolve the
    // optional native dep's types at build time (CI may not install them).
    // #3693: same better-sqlite3 identity as AgentDB (see shared-sqlite.ts).
    Database = await loadBetterSqlite3();
  } catch {
    // Native module absent (e.g. WASM-only host). Statusline fix still covers
    // the display; nothing to repair here.
    return res;
  }

  let db: any;
  try {
    db = new Database(dbPath, { timeout: 3000 });

    const tableExists = (name: string): boolean =>
      (db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name=?").get(name)?.c ?? 0) > 0;

    // Nothing to key off if there is no entries table.
    if (!tableExists('memory_entries')) { db.close(); return res; }

    const hasVectorIndexes = tableExists('vector_indexes');

    // Namespaces that actually have embeddings.
    const nsRows = db
      .prepare(
        "SELECT COALESCE(namespace, 'default') AS ns, COUNT(*) AS c " +
        'FROM memory_entries WHERE embedding IS NOT NULL GROUP BY ns',
      )
      .all() as Array<{ ns: string; c: number }>;

    // Which of those are already present in vector_indexes? If the table exists
    // and every embedded namespace already has a row, the DB is already healed
    // — return WITHOUT writing anything (common path on every MCP start).
    let needsWrite = !hasVectorIndexes;
    if (hasVectorIndexes) {
      const present = new Set(
        (db.prepare('SELECT name FROM vector_indexes').all() as Array<{ name: string }>).map(r => r.name),
      );
      needsWrite = nsRows.some(r => !present.has(String(r.ns || 'default')));
    }
    if (!needsWrite) { db.close(); return res; }

    // A write is needed. GUARD: never write into a structurally corrupt DB —
    // that risks worsening the damage. quick_check is cheaper than a full
    // integrity_check and only runs on the rare repair path, not every start.
    const qc = db.prepare('PRAGMA quick_check(1)').get() as Record<string, string> | undefined;
    const qcVal = qc ? String(Object.values(qc)[0] ?? '') : '';
    if (qcVal.toLowerCase() !== 'ok') {
      res.corrupt = true;
      db.close(); // release our handle before recovery may swap the file
      if (opts.autoRecover) {
        // Auto-fix: rebuild the corrupt DB (backup + verify + atomic swap), then
        // provision vector_indexes on the clean rebuild. This is what makes any
        // npx-deployed ruflo self-repair a corrupt memory DB on init / MCP start.
        const rec = await recoverMemoryDatabase(dbPath, { verbose: opts.verbose });
        if (rec.recovered) {
          const healed = await repairVectorIndexes(dbPath, { verbose: opts.verbose });
          return { ...healed, corrupt: true, recovered: true, backupPath: rec.backupPath };
        }
        if (opts.verbose) {
          console.log(`vector_indexes repair skipped — corruption (${qcVal}); auto-recovery not run (${rec.reason ?? 'unknown'})`);
        }
      } else if (opts.verbose) {
        console.log(
          'vector_indexes repair SKIPPED — memory DB reports corruption (' + qcVal + '). ' +
          'Recover with:  sqlite3 <db> .recover | sqlite3 <db>.recovered',
        );
      }
      return res;
    }

    if (!hasVectorIndexes) {
      db.exec(`CREATE TABLE IF NOT EXISTS vector_indexes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        dimensions INTEGER NOT NULL,
        metric TEXT DEFAULT 'cosine' CHECK(metric IN ('cosine', 'euclidean', 'dot')),
        hnsw_m INTEGER DEFAULT 16,
        hnsw_ef_construction INTEGER DEFAULT 200,
        hnsw_ef_search INTEGER DEFAULT 100,
        quantization_type TEXT CHECK(quantization_type IN ('none', 'scalar', 'product')),
        quantization_bits INTEGER DEFAULT 8,
        total_vectors INTEGER DEFAULT 0,
        last_rebuild_at INTEGER,
        created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
        updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
      )`);
      res.tableCreated = true;
    }

    // 384 = default ONNX model dim (Xenova/all-MiniLM-L6-v2); HNSW rejects
    // dim-mismatched inserts, so this must match the stored embeddings (#1947).
    const ensureRow = db.prepare(
      'INSERT OR IGNORE INTO vector_indexes (id, name, dimensions) VALUES (?, ?, 384)',
    );
    const setCount = db.prepare(
      'UPDATE vector_indexes SET total_vectors = ?, updated_at = ? WHERE name = ?',
    );

    const backfill = db.transaction(() => {
      // Parity with a fresh install's seed rows.
      ensureRow.run('default', 'default');
      ensureRow.run('patterns', 'patterns');

      const now = Date.now();
      for (const r of nsRows) {
        const ns = String(r.ns || 'default');
        ensureRow.run(ns, ns);
        setCount.run(r.c, now, ns);
        res.namespaces.push(ns);
      }
    });
    backfill();

    res.repaired = res.tableCreated || res.namespaces.length > 0;
    db.close();

    if (opts.verbose && res.repaired) {
      console.log(
        `vector_indexes ${res.tableCreated ? 'created' : 'refreshed'} — ` +
        `backfilled ${res.namespaces.length} namespace(s)`,
      );
    }
  } catch (e) {
    try { db?.close(); } catch { /* already closed */ }
    if (opts.verbose) {
      console.log(`vector_indexes repair skipped: ${(e as Error)?.message ?? e}`);
    }
  }
  return res;
}

/**
 * Initialize the memory database properly using sql.js
 */
export async function initializeMemoryDatabase(options: {
  backend?: string;
  dbPath?: string;
  force?: boolean;
  verbose?: boolean;
  migrate?: boolean;
}): Promise<MemoryInitResult> {
  const {
    backend = 'hybrid',
    dbPath: customPath,
    force = false,
    verbose = false,
    migrate = true
  } = options;

  const dbPath = resolveDbPath(customPath);
  const envDbPath = resolveDbPath();
  const skipsDefaultBridgeWarmup =
    Boolean(customPath?.trim()) &&
    Boolean(process.env.CLAUDE_FLOW_DB_PATH?.trim()) &&
    (dbPath === ':memory:' || envDbPath === ':memory:'
      ? dbPath !== envDbPath
      : canonicalizePath(dbPath) !== canonicalizePath(envDbPath));
  const dbDir = path.dirname(dbPath);

  try {
    // Create directory if needed
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    // Check for legacy installations
    if (migrate) {
      const legacyCheck = await checkAndMigrateLegacy({ dbPath, verbose });
      if (legacyCheck.needsMigration && verbose) {
        console.log(`Found legacy database (v${legacyCheck.legacyVersion}) with ${legacyCheck.legacyEntries} entries`);
      }
    }

    // Check existing database
    // #1791.6 — Idempotent re-init: if the database already exists and the
    // caller did not pass --force, treat it as a successful no-op instead of
    // an error. Callers (CLI, MCP tools, embeddings) can branch on
    // `alreadyExists` if they want a different message; previous behavior
    // surfaced an `[ERROR]` and a "Initialization failed" spinner even when
    // the existing DB was perfectly healthy.
    if (fs.existsSync(dbPath) && !force) {
      // #2568-followup: an existing DB may predate `vector_indexes` (or was
      // written by agentdb directly). Self-heal it here — this branch is hit on
      // every MCP-server start and `memory init`, so any ruflo repairs itself.
      // Idempotent + best-effort; never turns a healthy re-init into a failure.
      const heal = await repairVectorIndexes(dbPath, { verbose, autoRecover: true });
      return {
        success: true,
        alreadyExists: true,
        backend,
        dbPath,
        schemaVersion: '3.0.0',
        tablesCreated: heal.tableCreated ? ['vector_indexes'] : [],
        indexesCreated: [],
        features: {
          vectorEmbeddings: false,
          patternLearning: false,
          temporalDecay: false,
          hnswIndexing: heal.repaired,
          migrationTracking: false
        }
      };
    }

    // Try to use sql.js (WASM SQLite)
    let db: any;
    let usedSqlJs = false;

    try {
      // Dynamic import of sql.js
      const initSqlJs = (await import('sql.js')).default;
      const SQL = await initSqlJs();

      // Load existing database or create new
      if (fs.existsSync(dbPath) && force) {
        fs.unlinkSync(dbPath);
        // #2305: the recorded dimension of the deleted store no longer binds.
        _resetEmbeddingConfigCache();
      }

      db = new SQL.Database();
      usedSqlJs = true;
    } catch (e) {
      // sql.js not available, fall back to writing schema file
      if (verbose) {
        console.log('sql.js not available, writing schema file for later initialization');
      }
    }

    if (usedSqlJs && db) {
      // Execute schema
      db.run(MEMORY_SCHEMA_V3);

      // Insert initial metadata
      db.run(getInitialMetadata(backend, resolveEmbeddingConfig(process.cwd()).dimension));

      // Save to file
      const data = db.export();
      const buffer = Buffer.from(data);
      writeFileRestricted(resolveDbWriteTarget(dbPath), buffer, { encrypt: true });

      // Close database
      db.close();

      // Also create schema file for reference
      const schemaPath = path.join(dbDir, 'schema.sql');
      fs.writeFileSync(schemaPath, MEMORY_SCHEMA_V3 + '\n' + getInitialMetadata(backend, resolveEmbeddingConfig(process.cwd()).dimension));

      // ADR-053: Activate ControllerRegistry so controllers (ReasoningBank,
      // SkillLibrary, ExplainableRecall, etc.) are instantiated during init.
      // Skip when an explicit dbPath overrides CLAUDE_FLOW_DB_PATH so init
      // does not open or create the unrelated env-configured store (#2629, #5660).
      const controllerResult = skipsDefaultBridgeWarmup
        ? { activated: [], failed: [], initTimeMs: 0 }
        : await activateControllerRegistry(verbose);

      return {
        success: true,
        backend,
        dbPath,
        schemaVersion: '3.0.0',
        tablesCreated: [
          'memory_entries',
          'patterns',
          'pattern_history',
          'trajectories',
          'trajectory_steps',
          'migration_state',
          'sessions',
          'vector_indexes',
          'metadata'
        ],
        indexesCreated: [
          'idx_memory_namespace',
          'idx_memory_key',
          'idx_memory_type',
          'idx_memory_status',
          'idx_memory_created',
          'idx_memory_accessed',
          'idx_memory_owner',
          'idx_patterns_type',
          'idx_patterns_confidence',
          'idx_patterns_status',
          'idx_patterns_last_matched',
          'idx_pattern_history_pattern',
          'idx_steps_trajectory'
        ],
        features: {
          vectorEmbeddings: true,
          patternLearning: true,
          temporalDecay: true,
          hnswIndexing: true,
          migrationTracking: true
        },
        controllers: controllerResult,
      };
    } else {
      // Fall back to schema file approach
      const schemaPath = path.join(dbDir, 'schema.sql');
      fs.writeFileSync(schemaPath, MEMORY_SCHEMA_V3 + '\n' + getInitialMetadata(backend, resolveEmbeddingConfig(process.cwd()).dimension));

      // Create minimal valid SQLite file
      const sqliteHeader = Buffer.alloc(4096, 0);
      // SQLite format 3 header
      Buffer.from('SQLite format 3\0').copy(sqliteHeader, 0);
      sqliteHeader[16] = 0x10; // page size high byte (4096)
      sqliteHeader[17] = 0x00; // page size low byte
      sqliteHeader[18] = 0x01; // file format write version
      sqliteHeader[19] = 0x01; // file format read version
      sqliteHeader[24] = 0x00; // max embedded payload
      sqliteHeader[25] = 0x40;
      sqliteHeader[26] = 0x20; // min embedded payload
      sqliteHeader[27] = 0x20; // leaf payload

      writeFileRestricted(resolveDbWriteTarget(dbPath), sqliteHeader, { encrypt: true });

      // ADR-053: Activate ControllerRegistry even on fallback path
      const controllerResult = skipsDefaultBridgeWarmup
        ? { activated: [], failed: [], initTimeMs: 0 }
        : await activateControllerRegistry(verbose);

      return {
        success: true,
        backend,
        dbPath,
        schemaVersion: '3.0.0',
        tablesCreated: [
          'memory_entries (pending)',
          'patterns (pending)',
          'pattern_history (pending)',
          'trajectories (pending)',
          'trajectory_steps (pending)',
          'migration_state (pending)',
          'sessions (pending)',
          'vector_indexes (pending)',
          'metadata (pending)'
        ],
        indexesCreated: [],
        features: {
          vectorEmbeddings: true,
          patternLearning: true,
          temporalDecay: true,
          hnswIndexing: true,
          migrationTracking: true
        },
        controllers: controllerResult,
      };
    }
  } catch (error) {
    return {
      success: false,
      backend,
      dbPath,
      schemaVersion: '3.0.0',
      tablesCreated: [],
      indexesCreated: [],
      features: {
        vectorEmbeddings: false,
        patternLearning: false,
        temporalDecay: false,
        hnswIndexing: false,
        migrationTracking: false
      },
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Check if memory database is properly initialized
 */
export async function checkMemoryInitialization(dbPath?: string): Promise<{
  initialized: boolean;
  version?: string;
  backend?: string;
  features?: {
    vectorEmbeddings: boolean;
    patternLearning: boolean;
    temporalDecay: boolean;
  };
  tables?: string[];
}> {
  const path_ = resolveDbPath(dbPath);

  if (!fs.existsSync(path_)) {
    return { initialized: false };
  }

  // #3249: declared outside the try so the handle can be released on the
  // failure path as well as the success path.
  let db: any;

  try {
    // Try to load with sql.js
    const initSqlJs = (await import('sql.js')).default;
    const SQL = await initSqlJs();

    const fileBuffer = readFileMaybeEncrypted(path_, null);
    db = new SQL.Database(fileBuffer);

    // Check for metadata table
    const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table'");
    const tableNames = tables[0]?.values?.map(v => v[0] as string) || [];

    // Get version
    let version = 'unknown';
    let backend = 'unknown';
    try {
      const versionResult = db.exec("SELECT value FROM metadata WHERE key='schema_version'");
      version = versionResult[0]?.values[0]?.[0] as string || 'unknown';

      const backendResult = db.exec("SELECT value FROM metadata WHERE key='backend'");
      backend = backendResult[0]?.values[0]?.[0] as string || 'unknown';
    } catch {
      // Metadata table might not exist
    }

    return {
      initialized: true,
      version,
      backend,
      features: {
        vectorEmbeddings: tableNames.includes('vector_indexes'),
        patternLearning: tableNames.includes('patterns'),
        temporalDecay: tableNames.includes('pattern_history')
      },
      tables: tableNames
    };
  } catch {
    // Could not read database
    return { initialized: false };
  } finally {
    // #3249: release the handle on every path. An RFE1-encrypted image is not
    // parseable as SQLite, so the schema query above throws and the catch
    // returns — which used to skip the inline db.close() entirely, leaving the
    // sql.js Database and its MEMFS copy open for the life of the process.
    // Every memory MCP tool call runs this check, so a long session accumulates
    // one unclosed handle per call. Measured retention is a few hundred KiB per
    // leaked handle (it does not scale with image size).
    try {
      db?.close();
    } catch {
      // Already closed, or never successfully constructed.
    }
  }
}

/**
 * Apply temporal decay to patterns
 * Reduces confidence of patterns that haven't been used recently
 */
export async function applyTemporalDecay(dbPath?: string): Promise<{
  success: boolean;
  patternsDecayed: number;
  error?: string;
}> {
  const swarmDir = getMemoryRoot();
  const path_ = dbPath || path.join(swarmDir, 'memory.db');

  try {
    // #2878: decays `patterns` but rewrites the whole memory.db image, so it
    // races the memory_entries writers over the same file.
    return await withMemoryDbLock(path_, async () => {
      const initSqlJs = (await import('sql.js')).default;
      const SQL = await initSqlJs();

      const fileBuffer = readFileMaybeEncrypted(path_, null);
      const db = new SQL.Database(fileBuffer);

      // Apply decay: confidence *= exp(-decay_rate * days_since_last_use)
      const now = Date.now();
      const decayQuery = `
        UPDATE patterns
        SET
          confidence = confidence * (1.0 - decay_rate * ((? - COALESCE(last_matched_at, created_at)) / 86400000.0)),
          updated_at = ?
        WHERE status = 'active'
          AND confidence > 0.1
          AND (? - COALESCE(last_matched_at, created_at)) > 86400000
      `;

      db.run(decayQuery, [now, now, now]);

      const changes = db.getRowsModified();

      // Save (atomic — issue #2584: a torn full-image flush corrupts the store)
      const data = db.export();
      writeDbImagePreservingFormat(path_, data);
      db.close();

      return {
        success: true,
        patternsDecayed: changes
      };
    });
  } catch (error) {
    return {
      success: false,
      patternsDecayed: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * ONNX Model Manager for lazy loading embeddings
 * Avoids loading 100MB+ models unless actually needed
 */
interface EmbeddingModel {
  loaded: boolean;
  model: unknown;
  tokenizer: unknown;
  dimensions: number;
  /** Which model produced the vectors (ADR-527 checks it against the agent centroids). */
  modelId?: string;
  /**
   * ADR-454: distinguishes a hash-fallback state that's legitimately
   * permanent (no transformers package importable at all) from one caused
   * by an environmental/fixable failure (EACCES, ENOSPC, a transient
   * download failure) that should be retried rather than memoized forever.
   */
  degradedReason?: 'permanent' | 'retryable';
  lastAttemptAt?: number;
  /**
   * #5412: true when the function model's last output came from a hash
   * fallback inside the model provider (agentic-flow's ReasoningBank hashes
   * when its own model fails to load), so it must not be reported as ONNX.
   */
  producedHashVector?: () => boolean;
}

/** ADR-454: minimum interval before a 'retryable' degraded state re-attempts real init. */
const MODEL_INIT_RETRY_INTERVAL_MS = 60_000;

/**
 * State of the LOCAL embedding chain only (transformers.js / agentic-flow /
 * ruvector ONNX / hash). #3375: the AgentDB bridge's result is cached
 * separately in `bridgeEmbeddingInfo` and must never be written here — it used
 * to be recorded as `{ loaded: true, model: null }`, which made
 * generateLocalEmbedding() skip loading any local model and always return the
 * hash fallback, so rescueAgentdbEmbedder()'s `backend === 'onnx'` probe could
 * never pass.
 */
let embeddingModelState: EmbeddingModel | null = null;
let bridgeEmbeddingInfo: { dimensions: number } | null = null;

/**
 * #5347/#5348: why the local transformers.js chain did not produce a model on
 * the last attempt. Surfaced by embeddings_status instead of a bare 'mock'.
 */
export interface LocalEmbeddingFailure {
  stage: 'import' | 'download' | 'pipeline';
  message: string;
  at: string;
}
let lastLocalEmbeddingFailure: LocalEmbeddingFailure | null = null;
const warnedLocalEmbeddingFailures = new Set<string>();

function recordLocalEmbeddingFailure(stage: LocalEmbeddingFailure['stage'], message: string): void {
  lastLocalEmbeddingFailure = { stage, message, at: new Date().toISOString() };
  // stderr only (stdout is the MCP stdio channel); once per distinct message.
  const key = `${stage}:${message}`;
  if (!warnedLocalEmbeddingFailures.has(key)) {
    warnedLocalEmbeddingFailures.add(key);
    console.warn(`[ruflo] embedding model unavailable (${stage}): ${message}`);
  }
}

function makeDownloadProgressLogger(model: string): (p: { bytes: number; total?: number }) => void {
  let lastPct = -10;
  return ({ bytes, total }) => {
    if (!total) return;
    const pct = Math.floor((bytes / total) * 100);
    if (pct >= lastPct + 10) {
      lastPct = pct;
      console.error(`Downloading ${model}: ${pct}% (${(bytes / 1e6).toFixed(0)}/${(total / 1e6).toFixed(0)} MB)`);
    }
  };
}

/** Last local-embedder failure, or null when the last attempt loaded a model. */
export function getLocalEmbeddingFailure(): LocalEmbeddingFailure | null {
  return lastLocalEmbeddingFailure;
}

/**
 * Lazy load ONNX embedding model
 * Only loads when first embedding is requested
 */
export async function loadEmbeddingModel(options?: {
  modelPath?: string;
  verbose?: boolean;
}): Promise<{
  success: boolean;
  dimensions: number;
  modelName: string;
  loadTime?: number;
  error?: string;
}> {
  const { verbose = false } = options || {};
  const startTime = Date.now();

  // Already loaded
  const cached = bridgeEmbeddingInfo ?? (embeddingModelState?.loaded ? embeddingModelState : null);
  if (cached) {
    return {
      success: true,
      dimensions: cached.dimensions,
      modelName: 'cached',
      loadTime: 0
    };
  }

  // ADR-053: Try AgentDB v3 bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeLoadEmbeddingModel();
    if (bridgeResult && bridgeResult.success) {
      // #3375: cache the bridge result on its own. Do NOT mark the local
      // chain as loaded — the bridge's model is not callable from here.
      bridgeEmbeddingInfo = { dimensions: bridgeResult.dimensions };
      return bridgeResult;
    }
  }

  return loadLocalEmbeddingChain(verbose, startTime);
}

/**
 * Load the LOCAL embedding chain into `embeddingModelState`, never consulting
 * the AgentDB bridge. Used by loadEmbeddingModel() after the bridge declines,
 * and directly by generateLocalEmbedding() so the "bridge-free" contract the
 * #2312 comment on that function describes actually holds (#3375).
 */
type LocalChainResult = {
  success: boolean;
  dimensions: number;
  modelName: string;
  loadTime?: number;
  error?: string;
};

// #5349: concurrent callers share one in-flight load. The MCP server probes
// the backend next to the first memory call, and two parallel memory calls
// could already race; without this each would load the ONNX model itself.
let localChainInFlight: Promise<LocalChainResult> | null = null;

function loadLocalEmbeddingChain(verbose = false, startTime = Date.now()): Promise<LocalChainResult> {
  if (localChainInFlight) return localChainInFlight;
  const p = loadLocalEmbeddingChainOnce(verbose, startTime);
  localChainInFlight = p;
  const clear = () => { if (localChainInFlight === p) localChainInFlight = null; };
  p.then(clear, clear);
  return p;
}

async function loadLocalEmbeddingChainOnce(verbose = false, startTime = Date.now()): Promise<{
  success: boolean;
  dimensions: number;
  modelName: string;
  loadTime?: number;
  error?: string;
}> {
  if (embeddingModelState?.loaded) {
    const isRetryableDue =
      embeddingModelState.degradedReason === 'retryable' &&
      Date.now() - (embeddingModelState.lastAttemptAt ?? 0) >= MODEL_INIT_RETRY_INTERVAL_MS;
    if (!isRetryableDue) {
      return { success: true, dimensions: embeddingModelState.dimensions, modelName: 'cached', loadTime: 0 };
    }
    // Fall through to re-attempt real initialization — the retryable
    // failure (e.g. EACCES on the model cache dir) may now be fixed.
  }

  let sawRetryableFailure = false;

  // #2305: honour `.claude-flow/embeddings.json` instead of always loading
  // MiniLM/384 — unless the memory store already holds vectors of another
  // dimension, in which case its recorded dimension is kept (with a warning).
  // Both stores the memory path writes vectors to are checked, in the same
  // order the bridge uses, so the local chain and the bridge agree.
  const memoryDbPath = resolveDbPath();
  const embCfg = await resolveEffectiveEmbeddingConfig({
    root: process.cwd(),
    dbPaths: [memoryDbPath, path.join(path.dirname(memoryDbPath), 'agentdb-memory.db')],
  });
  // Both fallback packages bundle MiniLM only. A different 384-dimension
  // model still produces vectors in a different space.
  const bundledMiniLmFits = canUseBundledMiniLm(embCfg);

  try {
    // ADR-094: prefer @huggingface/transformers (clears protobufjs <7.5.5
    // critical RCE chain), fall back to legacy @xenova/transformers.
    // Inlined here rather than depending on @claude-flow/embeddings to
    // avoid a circular optional-dep at install time; the logic mirrors
    // @claude-flow/embeddings/src/transformers-loader.ts.
    let transformersSource: '@huggingface/transformers' | '@xenova/transformers' | null = null;
    let pipelineFn: ((task: string, model?: string) => Promise<unknown>) | null = null;
    let transformersModule: Record<string, unknown> | null = null;

    // #5347: keep the import error. On a platform with no onnxruntime-node
    // binding (Intel Macs) @huggingface/transformers throws at import, and
    // that must be reported rather than silently ending on the hash fallback.
    let hfImportError: unknown = null;
    {
      const tryLoad = async (specifier: string, onError?: (e: unknown) => void): Promise<Record<string, unknown> | null> => {
        try { return (await import(specifier)) as Record<string, unknown>; }
        catch (e) { onError?.(e); return null; }
      };
      const hf = await tryLoad('@huggingface/transformers', (e) => { hfImportError = e; });
      if (hf && typeof hf.pipeline === 'function') {
        pipelineFn = hf.pipeline as (t: string, m?: string) => Promise<unknown>;
        transformersSource = '@huggingface/transformers';
        transformersModule = hf;
      } else {
        const xen = await tryLoad('@xenova/transformers');
        if (xen && typeof xen.pipeline === 'function') {
          pipelineFn = xen.pipeline as (t: string, m?: string) => Promise<unknown>;
          transformersSource = '@xenova/transformers';
          transformersModule = xen;
        }
      }
    }

    // Recorded only if every branch below fails too: a bundled-MiniLM
    // fallback that loads is a working embedder, not a failure to report.
    let pendingFailure: { stage: LocalEmbeddingFailure['stage']; message: string } | null = null;
    const hfDiagnosis = hfImportError ? classifyTransformersImportError(hfImportError) : null;
    if (hfDiagnosis && hfDiagnosis.kind !== 'not-installed') {
      if (!pipelineFn) {
        pendingFailure = { stage: 'import', message: hfDiagnosis.message };
      } else if (verbose) {
        console.warn(`${hfDiagnosis.message} Using ${transformersSource} instead.`);
      }
    }

    if (pipelineFn && transformersSource) {
      // #2461: pipelineFn() can throw with `fetch failed` on Windows behind
      // a corporate proxy / strict firewall when transformers tries to pull
      // the model files from the HuggingFace CDN. Without the catch, that
      // throw escapes the outer try and aborts loadEmbeddingModel() with
      // success=false BEFORE we reach the (working) ruvector ONNX fallback
      // below — leaving embeddingModelState=null, which then crashes
      // generateLocalEmbedding() with "Cannot read properties of null
      // (reading 'model')" on every memory store / search call.
      try {
        if (verbose) {
          console.log(`Loading ONNX embedding model via ${transformersSource} (${embCfg.model})...`);
        }

        // ADR-454: route model downloads to a user-writable cache dir —
        // the package-relative default is root-owned under a system-prefix
        // global install, which throws EACCES for the runtime user.
        const cacheDir = resolveModelCacheDir();
        fs.mkdirSync(cacheDir, { recursive: true });
        const env = transformersModule?.env as { cacheDir: string } | undefined;
        if (env) env.cacheDir = cacheDir;

        // #5348: fetch the weights resumably into the library's own cache
        // first. A failure here keeps the partial file for the next attempt
        // and skips the pipeline, which would otherwise restart from byte 0.
        let stage: LocalEmbeddingFailure['stage'] = 'download';
        let embedder: unknown;
        try {
          const prefetch = await prefetchModelWeights({
            modelId: embCfg.model,
            cacheDir,
            source: transformersSource,
            env: env as Record<string, unknown> | undefined,
            download: verbose
              ? { onProgress: makeDownloadProgressLogger(embCfg.model) }
              : undefined,
          });
          if (verbose && prefetch.status === 'skipped') {
            console.log(`Model prefetch skipped (${prefetch.reason}); ${transformersSource} will fetch it.`);
          }
          stage = 'pipeline';
          embedder = await pipelineFn('feature-extraction', embCfg.model);
        } catch (err) {
          pendingFailure = { stage, message: err instanceof Error ? err.message : String(err) };
          throw err;
        }
        lastLocalEmbeddingFailure = null;

        embeddingModelState = {
          loaded: true,
          model: embedder,
          tokenizer: null,
          dimensions: embCfg.dimension,
          modelId: embCfg.model,
        };

        return {
          success: true,
          dimensions: embCfg.dimension,
          modelName: embCfg.model,
          loadTime: Date.now() - startTime
        };
      } catch (err) {
        // ADR-454: a real backend was importable and callable — this failure
        // (EACCES, ENOSPC, transient network error, etc.) is environmental,
        // not a missing dependency, so it must not be memoized permanently.
        sawRetryableFailure = true;
        if (verbose) {
          console.warn(
            `${transformersSource} pipeline init failed (${err instanceof Error ? err.message : String(err)}); ` +
            'falling through to ruvector ONNX / agentic-flow / hash fallback.'
          );
        }
        // Intentional fall-through to the next embedder branch.
      }
    }

    // Fallback: Check for agentic-flow ReasoningBank embeddings (v3)
    const reasoningBank = bundledMiniLmFits
      ? await import('agentic-flow/reasoningbank').catch(() => null)
      : null;

    if (reasoningBank?.computeEmbedding) {
      if (verbose) {
        console.log('Loading agentic-flow ReasoningBank embedding model...');
      }

      // #3113: register a callable, like the ruvector branch below —
      // generateLocalEmbedding() only invokes function models. The bundled
      // model is all-MiniLM-L6-v2 (384-dim, per agentic-flow's
      // getEmbeddingDimensions()).
      embeddingModelState = {
        loaded: true,
        model: (text: string) => reasoningBank.computeEmbedding(text),
        tokenizer: null,
        dimensions: 384,
        modelId: 'agentic-flow/all-MiniLM-L6-v2',
        // #5412: when agentic-flow can't load its model either, computeEmbedding
        // returns hash vectors (and logs "Falling back to hash-based
        // embeddings"). getEmbeddingKind() says which space it is in.
        producedHashVector: () => reasoningBank.getEmbeddingKind?.() === 'hash',
      };
      lastLocalEmbeddingFailure = null;

      return {
        success: true,
        dimensions: 384,
        modelName: 'agentic-flow/reasoningbank',
        loadTime: Date.now() - startTime
      };
    }

    // Fallback: Check for ruvector ONNX embedder (bundled MiniLM-L6-v2 since v0.2.15)
    // v0.2.16: LoRA B=0 fix makes AdaptiveEmbedder safe (identity when untrained)
    // Note: isReady() returns false until first embed() call (lazy init), so we
    // skip the isReady() gate and verify with a probe embed instead.
    const ruvector = bundledMiniLmFits ? await import('ruvector').catch(() => null) : null;

    if (ruvector?.initOnnxEmbedder) {
      try {
        await ruvector.initOnnxEmbedder();

        // Fallback: OptimizedOnnxEmbedder (raw ONNX, lazy-inits on first embed)
        const onnxEmb = ruvector.getOptimizedOnnxEmbedder?.();
        if (onnxEmb?.embed) {
          // Probe embed to trigger lazy ONNX init and verify it works
          const probe = await onnxEmb.embed('test');
          if (probe && probe.length > 0 && probe.length === embCfg.dimension && (Array.isArray(probe) ? probe.some((v: number) => v !== 0) : true)) {
            if (verbose) {
              console.log(`Loading ruvector ONNX embedder (all-MiniLM-L6-v2, ${probe.length}d)...`);
            }
            embeddingModelState = {
              loaded: true,
              model: (text: string) => onnxEmb.embed(text),
              tokenizer: null,
              dimensions: probe.length || 384,
              modelId: 'ruvector/all-MiniLM-L6-v2',
            };
            lastLocalEmbeddingFailure = null;
            return {
              success: true,
              dimensions: probe.length || 384,
              modelName: 'ruvector/onnx',
              loadTime: Date.now() - startTime
            };
          }
        }
      } catch {
        // ruvector ONNX init failed, continue to next fallback
      }
    }

    // No agentic-flow root-entry fallback: no published root exports
    // `embeddings`, and importing it runs its CLI main() in 3.0.0-alpha.x.

    // No ONNX model available - use fallback.
    // ADR-454: mark whether this is a permanent (no backend importable at
    // all) or retryable (a backend existed but init failed for an
    // environmental reason) degraded state, so a later call can re-attempt
    // real initialization once the condition is fixed.
    if (pendingFailure) recordLocalEmbeddingFailure(pendingFailure.stage, pendingFailure.message);
    embeddingModelState = {
      loaded: true,
      model: null, // Will use simple hash-based fallback
      tokenizer: null,
      dimensions: 128, // Smaller fallback dimensions
      degradedReason: sawRetryableFailure ? 'retryable' : 'permanent',
      lastAttemptAt: Date.now()
    };

    return {
      success: true,
      dimensions: 128,
      modelName: 'hash-fallback',
      loadTime: Date.now() - startTime
    };
  } catch (error) {
    return {
      success: false,
      dimensions: 0,
      modelName: 'none',
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Generate real embedding for text
 * Uses ONNX model if available, falls back to deterministic hash
 *
 * AUDIT #3: the `backend` field is the authoritative signal for whether the
 * returned vector carries real ONNX semantics ('onnx') or the deterministic
 * hash fallback ('mock'). The hash fallback produces inverted/meaningless
 * semantics, so operators MUST be able to tell the two apart even when the
 * `model` string reports a real model name (e.g. the AgentDB bridge always
 * labels its output 'Xenova/all-MiniLM-L6-v2' regardless of whether AgentDB's
 * own embedder is real or stubbed). Set `backend` truthfully by the path that
 * actually produced the vector. Do NOT change the embedding math.
 */
export async function generateEmbedding(
  text: string,
  options?: { normalize?: boolean },
): Promise<{
  embedding: number[];
  dimensions: number;
  model: string;
  backend: 'onnx' | 'mock';
}> {
  // #4724: AgentDB embed() has no normalize switch and always returns a unit
  // vector. A raw request has to use the local chain, which can skip L2.
  if (options?.normalize === false) {
    return generateLocalEmbedding(text, { normalize: false });
  }

  // ADR-053: Try AgentDB v3 bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeGenerateEmbedding(text);
    if (bridgeResult) {
      // The bridge labels its output with a real model name unconditionally;
      // honor the backend it reports if present, otherwise treat a real model
      // name as ONNX (the bridge only returns when AgentDB's embedder exists).
      const backend: 'onnx' | 'mock' =
        (bridgeResult as { backend?: 'onnx' | 'mock' }).backend ?? 'onnx';
      return { ...bridgeResult, backend };
    }
  }

  return generateLocalEmbedding(text);
}

/**
 * Generate an embedding using ONLY the local model chain (transformers.js /
 * ruvector ONNX / hash fallback) — never the AgentDB bridge.
 *
 * #2312: this MUST stay bridge-free. `memory-bridge.ts` rescues a degraded
 * agentdb embedder by delegating to this module; if that delegation went
 * through `generateEmbedding` (bridge-first), the call would re-enter the
 * patched `agentdb.embedder.embed` and recurse unboundedly:
 *
 *   generateEmbedding → bridgeGenerateEmbedding → embedder.embed (patched)
 *     → generateEmbedding → … (heap OOM at ~4 GB on CI, no stack overflow
 *     because the cycle is async/microtask-driven)
 *
 * Keeping the local chain as its own export breaks that cycle structurally.
 */
export async function generateLocalEmbedding(
  text: string,
  options?: { normalize?: boolean },
): Promise<{
  embedding: number[];
  dimensions: number;
  model: string;
  /** Model id behind an onnx vector, when known (ADR-527). */
  modelId?: string;
  backend: 'onnx' | 'mock';
}> {
  // Default true keeps the historical unit-norm embedding math.
  const normalize = options?.normalize !== false;
  // Ensure the LOCAL model is loaded. #3375: this must not go through
  // loadEmbeddingModel(), which is bridge-first — when the bridge answered
  // there, no local model was ever loaded and this function always returned
  // the hash fallback.
  //
  // ADR-454: also re-attempt when the memoized state is a 'retryable'
  // degraded fallback whose retry interval has elapsed — otherwise this
  // guard short-circuits past loadLocalEmbeddingChain()'s own retry check
  // and the fix (e.g. a now-writable cache dir) never gets exercised.
  const shouldRetryLoad =
    !embeddingModelState?.loaded ||
    (embeddingModelState.degradedReason === 'retryable' &&
      Date.now() - (embeddingModelState.lastAttemptAt ?? 0) >= MODEL_INIT_RETRY_INTERVAL_MS);
  if (shouldRetryLoad) {
    await loadLocalEmbeddingChain();
  }

  // #2461: loadEmbeddingModel() can leave embeddingModelState null when an
  // earlier loader (transformers fetch, ruvector init) throws and we never
  // reach the hash-fallback assignment. Don't lie with a `!` non-null
  // assertion — fall back to a synthetic hash-fallback state so we degrade
  // to the deterministic 128-dim hash embedding instead of crashing the
  // entire memory store/search path with "reading property 'model' of null".
  const state = embeddingModelState ?? {
    loaded: true,
    model: null,
    tokenizer: null,
    dimensions: 128,
  };

  // Use ONNX model if available
  if (state.model && typeof (state.model as any) === 'function') {
    try {
      const output = await (state.model as any)(text, { pooling: 'mean', normalize });
      // Handle @xenova/transformers (output.data), ruvector (plain array) and
      // typed-array (ReasoningBank Float32Array, #3114) formats. DataView is an
      // ArrayBuffer view without an iterator (Array.from gives []), so exclude it.
      const embedding = output?.data
        ? Array.from(output.data as Float32Array)
        : Array.isArray(output) ? output
        : ArrayBuffer.isView(output) && !(output instanceof DataView) ? Array.from(output as Float32Array) : null;
      if (embedding && state.producedHashVector?.()) {
        // #5412: a hash vector from the model provider carries no semantics either.
        (await import('./embedding-policy.js')).enforceNoStub('memory-initializer.generateLocalEmbedding');
        return {
          embedding,
          dimensions: embedding.length,
          model: 'hash-fallback',
          backend: 'mock'
        };
      }
      if (embedding) {
        return {
          embedding,
          dimensions: embedding.length,
          model: 'onnx',
          ...(state.modelId ? { modelId: state.modelId } : {}),
          backend: 'onnx'
        };
      }
    } catch {
      // Fall through to fallback
    }
  }

  // Deterministic hash-based fallback (for testing/demo without ONNX).
  // AUDIT #3: backend='mock' — these vectors do NOT carry real semantics.
  (await import('./embedding-policy.js')).enforceNoStub('memory-initializer.generateLocalEmbedding'); // "no stubs" strict mode
  const embedding = generateHashEmbedding(text, state.dimensions, normalize);
  return {
    embedding,
    dimensions: state.dimensions,
    model: 'hash-fallback',
    backend: 'mock'
  };
}

/**
 * #5349: probe which embedding backend memory actually runs on, for the
 * doctor check and the MCP startup warning. Uses the same probe string as
 * `embeddings_status` so the three never disagree about the backend.
 *
 * `generateEmbedding` is the authoritative signal: it tries the AgentDB
 * bridge first, then the local chain, and reports `backend` truthfully
 * (AUDIT #3). `configuredModel` is what the project asked for
 * (`.claude-flow/embeddings.json`, or the bundled MiniLM default); `model`
 * is what actually produced the probe vector. When the backend is mock,
 * `reason` says why the real model did not load, from the local chain's
 * memoized degraded state — 'retryable' means an environmental failure
 * (download, cache, permissions) worth fixing and retrying; 'permanent'
 * means no embedding backend is importable at all.
 */
export async function probeEmbeddingBackend(): Promise<{
  backend: 'onnx' | 'mock';
  configuredModel: string;
  model: string;
  reason?: string;
}> {
  const configured = resolveEmbeddingConfig(process.cwd());
  const probe = await generateEmbedding('ruflo embedding backend probe');
  if (probe.backend === 'onnx') {
    return { backend: 'onnx', configuredModel: configured.model, model: probe.model };
  }
  const degraded = embeddingModelState?.degradedReason;
  return {
    backend: 'mock',
    configuredModel: configured.model,
    model: probe.model,
    reason:
      degraded === 'retryable'
        ? 'the local embedding model failed to load (environmental failure, e.g. model download, cache, or permissions)'
        : 'no real embedding model could be loaded (no ONNX backend importable)',
  };
}

/**
 * Generate embeddings for multiple texts
 * Uses parallel execution for API-based providers (2-4x faster)
 * Note: Local ONNX inference is CPU-bound, so parallelism has limited benefit
 *
 * @param texts - Array of texts to embed
 * @param options - Batch options
 * @returns Array of embedding results with timing info
 */
export async function generateBatchEmbeddings(
  texts: string[],
  options?: {
    concurrency?: number; // Max concurrent embeddings (default: all)
    onProgress?: (completed: number, total: number) => void;
  }
): Promise<{
  results: Array<{ text: string; embedding: number[]; dimensions: number; model: string }>;
  totalTime: number;
  avgTime: number;
}> {
  const { concurrency = texts.length, onProgress } = options || {};
  const startTime = Date.now();

  // Ensure model is loaded first (prevents cold start in parallel)
  if (!embeddingModelState?.loaded) {
    await loadEmbeddingModel();
  }

  // Process in parallel with optional concurrency limit
  if (concurrency >= texts.length) {
    // Full parallelism
    const embeddings = await Promise.all(
      texts.map(async (text, i) => {
        const result = await generateEmbedding(text);
        onProgress?.(i + 1, texts.length);
        return { text, ...result };
      })
    );

    const totalTime = Date.now() - startTime;
    return {
      results: embeddings,
      totalTime,
      avgTime: totalTime / texts.length
    };
  }

  // Limited concurrency using chunking
  const results: Array<{ text: string; embedding: number[]; dimensions: number; model: string }> = [];
  let completed = 0;

  for (let i = 0; i < texts.length; i += concurrency) {
    const chunk = texts.slice(i, i + concurrency);
    const chunkResults = await Promise.all(
      chunk.map(async (text) => {
        const result = await generateEmbedding(text);
        completed++;
        onProgress?.(completed, texts.length);
        return { text, ...result };
      })
    );
    results.push(...chunkResults);
  }

  const totalTime = Date.now() - startTime;
  return {
    results,
    totalTime,
    avgTime: totalTime / texts.length
  };
}

/**
 * Generate deterministic hash-based embedding
 * Not semantic, but deterministic and useful for testing
 */
function generateHashEmbedding(text: string, dimensions: number, normalize = true): number[] {
  const embedding: number[] = new Array(dimensions).fill(0);

  // Simple hash-based approach for reproducibility
  const words = text.toLowerCase().split(/\s+/);

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    for (let j = 0; j < word.length; j++) {
      const charCode = word.charCodeAt(j);
      const idx = (charCode * (i + 1) * (j + 1)) % dimensions;
      embedding[idx] += Math.sin(charCode * 0.1) * 0.1;
    }
  }

  // Normalize to unit vector unless the caller asked for the raw vector (#4724).
  if (!normalize) return embedding;
  const magnitude = Math.sqrt(embedding.reduce((sum, v) => sum + v * v, 0)) || 1;
  return embedding.map(v => v / magnitude);
}

/**
 * Verify memory initialization works correctly
 * Tests: write, read, search, patterns
 */
export async function verifyMemoryInit(dbPath: string, options?: {
  verbose?: boolean;
}): Promise<{
  success: boolean;
  tests: {
    name: string;
    passed: boolean;
    details?: string;
    duration?: number;
  }[];
  summary: {
    passed: number;
    failed: number;
    total: number;
  };
}> {
  const { verbose = false } = options || {};
  const tests: { name: string; passed: boolean; details?: string; duration?: number }[] = [];

  try {
    const initSqlJs = (await import('sql.js')).default;
    const SQL = await initSqlJs();
    const fs = await import('fs');

    // Load database
    const fileBuffer = readFileMaybeEncrypted(dbPath, null);
    const db = new SQL.Database(fileBuffer);

    // Test 1: Schema verification
    const schemaStart = Date.now();
    const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table'");
    const tableNames = tables[0]?.values?.map(v => v[0] as string) || [];
    const expectedTables = ['memory_entries', 'patterns', 'metadata', 'vector_indexes'];
    const missingTables = expectedTables.filter(t => !tableNames.includes(t));

    tests.push({
      name: 'Schema verification',
      passed: missingTables.length === 0,
      details: missingTables.length > 0 ? `Missing: ${missingTables.join(', ')}` : `${tableNames.length} tables found`,
      duration: Date.now() - schemaStart
    });

    // Test 2: Write entry
    const writeStart = Date.now();
    const testId = `test_${Date.now()}`;
    const testKey = 'verification_test';
    const testValue = 'This is a verification test entry for memory initialization';

    try {
      db.run(`
        INSERT INTO memory_entries (id, key, namespace, content, type, created_at, updated_at)
        VALUES (?, ?, 'test', ?, 'semantic', ?, ?)
      `, [testId, testKey, testValue, Date.now(), Date.now()]);

      tests.push({
        name: 'Write entry',
        passed: true,
        details: 'Entry written successfully',
        duration: Date.now() - writeStart
      });
    } catch (e) {
      tests.push({
        name: 'Write entry',
        passed: false,
        details: e instanceof Error ? e.message : 'Write failed',
        duration: Date.now() - writeStart
      });
    }

    // Test 3: Read entry
    const readStart = Date.now();
    try {
      const result = db.exec(`SELECT content FROM memory_entries WHERE id = ?`, [testId]);
      const content = result[0]?.values[0]?.[0] as string;

      tests.push({
        name: 'Read entry',
        passed: content === testValue,
        details: content === testValue ? 'Content matches' : 'Content mismatch',
        duration: Date.now() - readStart
      });
    } catch (e) {
      tests.push({
        name: 'Read entry',
        passed: false,
        details: e instanceof Error ? e.message : 'Read failed',
        duration: Date.now() - readStart
      });
    }

    // Test 4: Write with embedding
    const embeddingStart = Date.now();
    try {
      const { embedding, dimensions, model } = await generateEmbedding(testValue);
      const embeddingJson = JSON.stringify(embedding);

      db.run(`
        UPDATE memory_entries
        SET embedding = ?, embedding_dimensions = ?, embedding_model = ?
        WHERE id = ?
      `, [embeddingJson, dimensions, model, testId]);

      tests.push({
        name: 'Generate embedding',
        passed: true,
        details: `${dimensions}-dim vector (${model})`,
        duration: Date.now() - embeddingStart
      });
    } catch (e) {
      tests.push({
        name: 'Generate embedding',
        passed: false,
        details: e instanceof Error ? e.message : 'Embedding failed',
        duration: Date.now() - embeddingStart
      });
    }

    // Test 5: Pattern storage
    const patternStart = Date.now();
    try {
      const patternId = `pattern_${Date.now()}`;
      db.run(`
        INSERT INTO patterns (id, name, pattern_type, condition, action, confidence, created_at, updated_at)
        VALUES (?, 'test-pattern', 'task-routing', 'test condition', 'test action', 0.5, ?, ?)
      `, [patternId, Date.now(), Date.now()]);

      tests.push({
        name: 'Pattern storage',
        passed: true,
        details: 'Pattern stored with confidence scoring',
        duration: Date.now() - patternStart
      });

      // Cleanup test pattern
      db.run(`DELETE FROM patterns WHERE id = ?`, [patternId]);
    } catch (e) {
      tests.push({
        name: 'Pattern storage',
        passed: false,
        details: e instanceof Error ? e.message : 'Pattern storage failed',
        duration: Date.now() - patternStart
      });
    }

    // Test 6: Vector index configuration
    const indexStart = Date.now();
    try {
      const indexResult = db.exec(`SELECT name, dimensions, hnsw_m, hnsw_ef_construction FROM vector_indexes`);
      const indexes = indexResult[0]?.values || [];

      tests.push({
        name: 'Vector index config',
        passed: indexes.length > 0,
        details: `${indexes.length} indexes configured (HNSW M=16, ef=200)`,
        duration: Date.now() - indexStart
      });
    } catch (e) {
      tests.push({
        name: 'Vector index config',
        passed: false,
        details: e instanceof Error ? e.message : 'Index check failed',
        duration: Date.now() - indexStart
      });
    }

    // Verification is read-only: sql.js holds an in-memory copy; discarding it on
    // close() leaves the on-disk DB untouched. Writing back here would race the
    // still-open better-sqlite3 handle (WAL) owned by ControllerRegistry /
    // repairVectorIndexes — atomic rename fails with EPERM on Windows (#2596)
    // and risks clobbering concurrent writes on all platforms.
    db.close();

    const passed = tests.filter(t => t.passed).length;
    const failed = tests.filter(t => !t.passed).length;

    return {
      success: failed === 0,
      tests,
      summary: {
        passed,
        failed,
        total: tests.length
      }
    };
  } catch (error) {
    return {
      success: false,
      tests: [{
        name: 'Database access',
        passed: false,
        details: error instanceof Error ? error.message : 'Unknown error'
      }],
      summary: { passed: 0, failed: 1, total: 1 }
    };
  }
}

/**
 * Store an entry directly using sql.js
 * This bypasses MCP and writes directly to the database
 */
export async function storeEntry(options: {
  key: string;
  value: string;
  namespace?: string;
  generateEmbeddingFlag?: boolean;
  tags?: string[];
  /** #1426: JSON object persisted to the metadata column. */
  metadata?: Record<string, unknown>;
  ttl?: number;
  dbPath?: string;
  upsert?: boolean;
  requireNative?: boolean;
  appendOnly?: boolean;
  appendConditions?: AppendCondition[];
  /** ADR-323: defaults to 'unknown' when omitted. */
  provenanceType?: string;
}): Promise<{
  success: boolean;
  id: string;
  embedding?: { dimensions: number; model: string };
  error?: string;
  /** #2968: set when the bridge's checkpoint failed in a way indicating
   *  this write may not be durably persisted (sql.js fallback driver). */
  persistWarning?: string;
  /** #3325: set by the bridge when an embedding was requested but none could
   *  be produced — the row is stored without a vector. */
  embeddingError?: string;
}> {
  if (options.appendOnly && !options.requireNative) {
    return { success: false, id: '', error: 'Immutable append requires a native writer' };
  }

  // ADR-323: validate before touching either backend so an invalid value
  // gets one clear error instead of a raw SQLite CHECK-constraint failure
  // from whichever path (bridge vs sql.js) happens to run.
  if (options.provenanceType !== undefined && !isValidProvenanceType(options.provenanceType)) {
    return {
      success: false,
      id: '',
      error: `Invalid provenance type "${options.provenanceType}" — must be one of: ${PROVENANCE_TYPES.join(', ')}`,
    };
  }

  // ADR-053: Try AgentDB v3 bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeStoreEntry(options);
    if (bridgeResult) {
      // bridgeStoreEntry already persisted the row + embedding to options.dbPath
      // (or the default AgentDB store when dbPath is omitted). Only a write to
      // the default CLI memory.db needs mirroring into the sibling AgentDB store;
      // explicit non-default paths must neither touch the default store / HNSW
      // index nor replay the primary write (#5314, #5536).
      if (bridgeResult.success) {
        const ns = options.namespace || 'default';
        if (options.dbPath === undefined) {
          if (bridgeResult.rawEmbedding && isDefaultMemoryDbPath(resolveDbPath())) {
            removeHNSWEntriesByKey(options.key, ns);
          }
        } else if (isDefaultMemoryDbPath(options.dbPath)) {
          removeHNSWEntriesByKey(options.key, ns);
          const mirrorDbPath = typeof bridge.siblingAgentDbPath === 'function'
            ? (bridge.siblingAgentDbPath(options.dbPath) ?? undefined)
            : undefined;
          const mirrorEntry = { id: bridgeResult.id, key: options.key, namespace: ns, content: options.value };
          const mirrorRow = { tags: options.tags ?? [], expiresAt: bridgeResult.expiresAt ?? null };
          if (bridgeResult.rawEmbedding) {
            await addToHNSWIndex(bridgeResult.id, bridgeResult.rawEmbedding, mirrorEntry, mirrorRow, mirrorDbPath).catch(() => {});
          } else {
            // #5726: --no-embedding (or a failed embedding) still belongs in
            // the store MCP sessions read, just without a vector.
            await mirrorRowWithoutVector(bridgeResult.id, mirrorEntry, mirrorRow, mirrorDbPath);
          }
        }
      }
      return bridgeResult;
    }
    const damaged = damagedDefaultStoreError(bridge, options.dbPath);
    if (damaged) return { success: false, id: '', error: damaged };
  }

  if (options.requireNative || options.appendConditions) {
    return { success: false, id: '', error: 'Native memory writer required; refusing whole-image sql.js fallback' };
  }

  // Fallback: raw sql.js
  const {
    key,
    value,
    namespace = 'default',
    generateEmbeddingFlag = true,
    tags = [],
    ttl,
    dbPath: customPath,
    upsert: requestedUpsert = false,
    provenanceType
  } = options;
  const upsert = requestedUpsert && !options.appendOnly;

  const dbPath = resolveDbPath(customPath);

  try {
    if (!fs.existsSync(dbPath)) {
      return { success: false, id: '', error: 'Database not initialized. Run: claude-flow memory init' };
    }

    // #2735 — refuse an unsafe whole-image write while a native WAL
    // connection appears to be attached (sidecars on disk). See
    // hasNativeWalSidecars()'s doc comment for the corruption mechanism
    // this closes and its known residual (the narrow assess-then-write
    // race). This check gates ensureSchemaColumns()'s own whole-image
    // write below too, not just this function's.
    await releaseOwnNativeHandle(dbPath);
    if (await hasNativeWalSidecars(dbPath)) {
      return {
        success: false,
        id: '',
        error: await walRefusalError('write', options.dbPath),
      };
    }

    const id = `entry_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    const now = Date.now();
    const expiresAt = ttl ? now + (ttl * 1000) : null;

    // Generate embedding if requested.
    // #2878: deliberately BEFORE the lock. Embedding generation can take
    // hundreds of ms (ONNX). Running it inside the critical section would
    // hold every other writer off for its whole duration and push them
    // toward the acquire timeout.
    let embeddingJson: string | null = null;
    let embeddingDimensions: number | null = null;
    let embeddingModel: string | null = null;

    if (generateEmbeddingFlag && value.length > 0) {
      const embResult = await generateEmbedding(value);
      embeddingJson = JSON.stringify(embResult.embedding);
      embeddingDimensions = embResult.dimensions;
      embeddingModel = embResult.model;
    }

    // #2878: load → mutate → persist must be atomic against other writers.
    // Without this, two concurrent stores both read the same predecessor
    // image and the last flush silently drops the other's row while still
    // reporting success.
    await withMemoryDbLock(dbPath, async () => {
      // Embedding or waiting for the lock can invalidate the earlier WAL
      // check. A cold configuration read can leave orphaned sidecars.
      // Release our cached handle and recheck before migration or loading
      // the sql.js image. Refuse if the existing probe still reports unsafe.
      await releaseOwnNativeHandle(dbPath);
      if (await hasNativeWalSidecars(dbPath)) {
        throw new Error(await walRefusalError('write', options.dbPath));
      }

      // Ensure schema has all required columns (migration for older DBs)
      await ensureSchemaColumns(dbPath);

      const initSqlJs = (await import('sql.js')).default;
      const SQL = await initSqlJs();

      const fileBuffer = readFileMaybeEncrypted(dbPath, null);
      const db = new SQL.Database(fileBuffer);
      let persistedProvenance = provenanceType ?? 'unknown';
      if (upsert && provenanceType === undefined) {
        try {
          const stmt = db.prepare(
            'SELECT provenance_type FROM memory_entries WHERE namespace = ? AND key = ? LIMIT 1'
          );
          stmt.bind([namespace, key]);
          if (stmt.step()) {
            const existingType = stmt.get()[0];
            persistedProvenance = isValidProvenanceType(existingType) ? existingType : 'unknown';
          }
          stmt.free();
        } catch { /* legacy schema or new row — keep unknown */ }
      }

      // #1941: provision a `vector_indexes` row for this namespace before the
      // entry insert. The HNSW lookup uses this table to find which namespaces
      // are indexed — without a row, `memory_search({namespace:"X"})` returns
      // 0 even when memory_entries holds matching rows. INSERT OR IGNORE
      // preserves the existing `default` / `patterns` rows.
      try {
        db.run(
          `INSERT OR IGNORE INTO vector_indexes (id, name, dimensions) VALUES (?, ?, ?)`,
          [namespace, namespace, embeddingDimensions ?? 384]
        );
      } catch { /* vector_indexes may not exist on legacy DBs — fall through */ }

      // Insert or update entry (upsert mode uses REPLACE)
      const insertSql = upsert
        ? `INSERT OR REPLACE INTO memory_entries (
            id, key, namespace, content, type,
            embedding, embedding_dimensions, embedding_model,
            tags, metadata, provenance_type, created_at, updated_at, expires_at, status
          ) VALUES (?, ?, ?, ?, 'semantic', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        : `INSERT INTO memory_entries (
            id, key, namespace, content, type,
            embedding, embedding_dimensions, embedding_model,
            tags, metadata, provenance_type, created_at, updated_at, expires_at, status
          ) VALUES (?, ?, ?, ?, 'semantic', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')`;

      try {
        db.run(insertSql, [
          id,
          key,
          namespace,
          value,
          embeddingJson,
          embeddingDimensions,
          embeddingModel,
          tags.length > 0 ? JSON.stringify(tags) : null,
          JSON.stringify(options.metadata ?? {}),
          persistedProvenance,
          now,
          now,
          expiresAt
        ]);
      } catch (e) {
        // Don't leave the handle open (and the lock held) on a constraint
        // failure — the outer catch turns this into the caller's error.
        db.close();
        throw e;
      }

      // Save
      const data = db.export();
      writeDbImagePreservingFormat(dbPath, data);
      db.close();
    });

    // Add to HNSW index for faster future searches (only when targeting the
    // default CLI memory store; explicit non-default paths must not mutate
    // the default HNSW index or default AgentDB store, #5536).
    if (embeddingJson && isDefaultMemoryDbPath(dbPath)) {
      const embResult = JSON.parse(embeddingJson) as number[];
      if (upsert) removeHNSWEntriesByKey(key, namespace);
      await addToHNSWIndex(id, embResult, {
        id,
        key,
        namespace,
        content: value
      }, { tags, expiresAt });
    } else if (isDefaultMemoryDbPath(dbPath)) {
      // #5726: same default AgentDB target addToHNSWIndex() mirrors to.
      if (upsert) removeHNSWEntriesByKey(key, namespace);
      await mirrorRowWithoutVector(id, { id, key, namespace, content: value }, { tags, expiresAt }, undefined);
    }

    return {
      success: true,
      id,
      embedding: embeddingJson ? { dimensions: embeddingDimensions!, model: embeddingModel! } : undefined
    };
  } catch (error) {
    return {
      success: false,
      id: '',
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Search entries using sql.js with vector similarity
 * Uses HNSW index for 150x faster search when available
 */
export async function searchEntries(options: {
  query: string;
  namespace?: string;
  limit?: number;
  threshold?: number;
  dbPath?: string;
  /** ADR-323: restrict results to these provenance types (e.g. exclude
   *  'user_claim' when retrieving for fact-checking, per MemSyco-Bench's
   *  sycophancy finding). Omit/empty = no filtering (all types). */
  provenanceFilter?: string[];
}): Promise<{
  success: boolean;
  results: {
    id: string;
    key: string;
    content: string;
    score: number;
    namespace: string;
    provenanceType?: string;
    /** Dream Cycle 2026-09-03: the query-time cosine score above already
     *  consumes this vector — surfaced so SmartRetrieval's MMR step can
     *  reuse it instead of falling back to a text-overlap proxy. Internal
     *  plumbing only; CLI/MCP response mappers do not forward this field. */
    embedding?: number[];
  }[];
  searchTime: number;
  /** Rows whose stored vector length differs from the query's, so their
   *  vector score was not used (they can still match by keyword). Non-zero
   *  means the store mixes embedding models, e.g. after a hash fallback. */
  skippedMismatchedEmbeddings?: number;
  /** #5349: which embedder backend produced the query vector, threaded up
   *  from bridgeSearchEntries (bridge path) or generateEmbedding (sql.js
   *  path). 'mock' means no real model was available. */
  embeddingBackend?: 'onnx' | 'mock';
  error?: string;
}> {
  if (options.provenanceFilter?.length) {
    const invalid = options.provenanceFilter.filter(p => !isValidProvenanceType(p));
    if (invalid.length > 0) {
      return {
        success: false,
        results: [],
        searchTime: 0,
        error: `Invalid provenance filter value(s): ${invalid.join(', ')} — must be one of: ${PROVENANCE_TYPES.join(', ')}`,
      };
    }
  }

  // ADR-053: Try AgentDB v3 bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeSearchEntries(options);
    if (bridgeResult) return bridgeResult;
    const damaged = damagedDefaultStoreError(bridge, options.dbPath);
    if (damaged) return { success: false, results: [], searchTime: 0, error: damaged };
  }

  // Fallback: raw sql.js
  const {
    query,
    namespace,
    limit = 10,
    threshold = DEFAULT_SEARCH_THRESHOLD,
    dbPath: customPath,
    provenanceFilter
  } = options;
  const effectiveNamespace = namespace || 'all';

  const dbPath = resolveDbPath(customPath);
  const startTime = Date.now();

  try {
    if (!fs.existsSync(dbPath)) {
      return { success: false, results: [], searchTime: 0, error: 'Database not found' };
    }

    // #5065: a search never migrates, locks or persists anything. A store that
    // needs migrating is refused instead (any write upgrades it).
    const schemaError = await readOnlySchemaError(dbPath);
    if (schemaError) {
      return { success: false, results: [], searchTime: Date.now() - startTime, error: schemaError };
    }

    // Generate query embedding
    const queryEmb = await generateEmbedding(query);
    const queryEmbedding = queryEmb.embedding;

    // Try RaBitQ pre-filter first (32× compressed Hamming scan)
    try {
      const { ensureRabitqIndex, searchRabitq } = await import('./rabitq-index.js');
      // #4203: build/rebuild on demand — without this the index was only ever
      // populated by the explicit `embeddings_rabitq_build` tool, so this
      // pre-filter always missed.
      // #5065: built in memory only; a search does not write rabitq.meta.json.
      const rabitqReady = await ensureRabitqIndex({ dbPath, dimensions: queryEmbedding.length, persistMeta: false });
      const rabitqCandidates = rabitqReady
        ? await searchRabitq(queryEmbedding, { k: limit * 2, namespace: effectiveNamespace })
        : null;
      if (rabitqCandidates && rabitqCandidates.length > 0) {
        // Rerank candidates with exact cosine similarity from SQLite
        const initSqlJs = (await import('sql.js')).default;
        const SQL = await initSqlJs();
        const fileBuffer = readFileMaybeEncrypted(dbPath, null);
        const db = new SQL.Database(fileBuffer);
        let skippedMismatched = 0;
        const reranked: { id: string; key: string; content: string; score: number; namespace: string; provenanceType?: string; embedding?: number[] }[] = [];

        for (const candidate of rabitqCandidates) {
          // ADR-323: provenance_type is fetched in the same per-candidate
          // query (no extra round-trip) so a provenance-filtered search
          // still gets RaBitQ's speedup instead of falling back to brute
          // force.
          const stmt = db.prepare(`SELECT content, embedding, provenance_type FROM memory_entries WHERE id = ? AND ${liveMemoryRowSql()}`);
          stmt.bind([candidate.id]);
          if (stmt.step()) {
            const [content, embeddingJson, provenanceTypeVal] = stmt.get() as [string, string | null, string | null];
            if (provenanceFilter?.length && !provenanceFilter.includes(provenanceTypeVal || 'unknown')) {
              stmt.free();
              continue;
            }
            let score = 0;
            let parsedEmbedding: number[] | undefined;
            if (embeddingJson) {
              try {
                parsedEmbedding = JSON.parse(embeddingJson) as number[];
                score = cosineSim(queryEmbedding, parsedEmbedding);
                if (parsedEmbedding.length !== queryEmbedding.length) skippedMismatched++;
              } catch { /* skip */ }
            }
            if (score >= threshold) {
              reranked.push({
                id: candidate.id.substring(0, 12),
                key: candidate.key || candidate.id.substring(0, 15),
                content: (content || '').substring(0, 60) + ((content || '').length > 60 ? '...' : ''),
                score,
                namespace: candidate.namespace,
                provenanceType: provenanceTypeVal || 'unknown',
                embedding: parsedEmbedding,
              });
            }
          }
          stmt.free();
        }
        db.close();

        // A filtered ANN candidate window can underfill even when qualifying
        // rows exist outside that window. Fall through to the authoritative
        // filtered SQL scan unless ANN filled the requested page.
        if (reranked.length > 0 && (!provenanceFilter?.length || reranked.length >= limit)) {
          reranked.sort((a, b) => b.score - a.score);
          return { success: true, results: reranked.slice(0, limit), searchTime: Date.now() - startTime, ...(skippedMismatched ? { skippedMismatchedEmbeddings: skippedMismatched } : {}), embeddingBackend: queryEmb.backend };
        }
      }
    } catch { /* RaBitQ unavailable, fall through */ }

    // Try HNSW search (150x faster than brute-force)
    // #5065: only an index this process already opened. Opening one creates
    // and writes hnsw.index (and saves its metadata); the scan below covers it.
    // #5665: the in-process HNSW singleton only indexes the default store;
    // skip it for any explicit non-default dbPath so the SQL scan reads that file.
    const hnswResults = isDefaultMemoryDbPath(dbPath)
      ? await searchHNSWIndex(queryEmbedding, {
          k: provenanceFilter?.length ? Math.max(limit * 4, limit + 32) : limit,
          namespace: effectiveNamespace,
          existingOnly: true,
          dbPath,
        })
      : null;
    if (hnswResults && hnswResults.length > 0) {
      // Filter by threshold
      let filtered: Array<{ id: string; key: string; content: string; score: number; namespace: string; provenanceType?: string }> =
        hnswResults.filter(r => r.score >= threshold);

      // ADR-323: the in-memory HNSW index doesn't carry provenance_type on
      // its entries, so resolve it from SQLite for a consistent result shape
      // and apply any trust filter before returning.
      if (filtered.length > 0) {
        try {
          const initSqlJs = (await import('sql.js')).default;
          const SQL = await initSqlJs();
          const fileBuffer = readFileMaybeEncrypted(dbPath, null);
          const db = new SQL.Database(fileBuffer);
          const provenanceByKey = new Map<string, string>();
          for (const r of filtered) {
            const stmt = db.prepare(`SELECT provenance_type FROM memory_entries WHERE namespace = ? AND key = ? AND ${liveMemoryRowSql()} LIMIT 1`);
            stmt.bind([r.namespace, r.key]);
            if (stmt.step()) {
              provenanceByKey.set(JSON.stringify([r.namespace, r.key]), (stmt.get()[0] as string | null) || 'unknown');
            }
            stmt.free();
          }
          db.close();
          filtered = filtered
            .filter(r => provenanceByKey.has(JSON.stringify([r.namespace, r.key])))
            .map(r => ({ ...r, provenanceType: provenanceByKey.get(JSON.stringify([r.namespace, r.key])) || 'unknown' }));
          if (provenanceFilter?.length) {
            filtered = filtered.filter(r => provenanceFilter.includes(r.provenanceType!));
          }
        } catch {
          // An ANN hit alone cannot prove the row is still live. Fall back
          // to the authoritative SQL scan if liveness cannot be checked.
          filtered = [];
        }
      }

      if (filtered.length >= limit) {
        return {
          success: true,
          results: filtered.slice(0, limit),
          searchTime: Date.now() - startTime,
          embeddingBackend: queryEmb.backend
        };
      }
      // The ANN window did not contain enough matching provenance rows.
      // Continue into the filtered SQL path to avoid false-empty/underfilled
      // results caused by post-filtering only the unfiltered top-k.
    }

    // Fall back to brute-force SQLite search
    const initSqlJs = (await import('sql.js')).default;
    const SQL = await initSqlJs();

    const fileBuffer = readFileMaybeEncrypted(dbPath, null);
    const db = new SQL.Database(fileBuffer);

    // Get entries with embeddings
    // ADR-323: build the WHERE clause incrementally so namespace and
    // provenance filters compose (both, either, or neither).
    const whereClauses = [liveMemoryRowSql()];
    const whereParams: (string)[] = [];
    if (effectiveNamespace !== 'all') {
      whereClauses.push('namespace = ?');
      whereParams.push(effectiveNamespace);
    }
    if (provenanceFilter?.length) {
      whereClauses.push(`provenance_type IN (${provenanceFilter.map(() => '?').join(',')})`);
      whereParams.push(...provenanceFilter);
    }
    // #2982: without ORDER BY, SQLite returns the oldest-inserted rows, so past
    // the window the newest entries were never scored. Read newest first, with
    // the same window as the memory bridge (#4397, CLAUDE_FLOW_SEARCH_WINDOW).
    const { resolveBridgeSearchWindow } = await import('./memory-bridge.js');
    const searchStmt = db.prepare(
      `SELECT id, key, namespace, content, embedding, provenance_type FROM memory_entries WHERE ${whereClauses.join(' AND ')} ORDER BY updated_at DESC LIMIT ${resolveBridgeSearchWindow()}`
    );
    if (whereParams.length > 0) {
      searchStmt.bind(whereParams);
    }
    const searchRows: unknown[][] = [];
    while (searchStmt.step()) {
      searchRows.push(searchStmt.get());
    }
    searchStmt.free();
    const entries = searchRows.length > 0 ? [{ values: searchRows }] : [];

    // The scan is authoritative: count mismatches from it alone, not the ANN pass.
    let skippedMismatched = 0;
    const results: { id: string; key: string; content: string; score: number; namespace: string; provenanceType?: string; embedding?: number[] }[] = [];

    if (entries[0]?.values) {
      for (const row of entries[0].values) {
        const [id, key, ns, content, embeddingJson, provenanceTypeVal] = row as [string, string, string, string, string | null, string | null];

        let score = 0;
        let parsedEmbedding: number[] | undefined;

        if (embeddingJson) {
          try {
            parsedEmbedding = JSON.parse(embeddingJson) as number[];
            score = cosineSim(queryEmbedding, parsedEmbedding);
                if (parsedEmbedding.length !== queryEmbedding.length) skippedMismatched++;
          } catch {
            // Invalid embedding, use keyword score
            parsedEmbedding = undefined;
          }
        }

        // Fallback to keyword matching
        if (score < threshold) {
          const lowerContent = (content || '').toLowerCase();
          const lowerQuery = query.toLowerCase();
          const words = lowerQuery.split(/\s+/);
          const matchCount = words.filter(w => lowerContent.includes(w)).length;
          const keywordScore = matchCount / words.length * 0.5;
          score = Math.max(score, keywordScore);
        }

        if (score >= threshold) {
          results.push({
            id: id.substring(0, 12),
            key: key || id.substring(0, 15),
            content: (content || '').substring(0, 60) + ((content || '').length > 60 ? '...' : ''),
            score,
            namespace: ns || 'default',
            provenanceType: provenanceTypeVal || 'unknown',
            embedding: parsedEmbedding,
          });
        }
      }
    }

    db.close();

    // Sort by score
    results.sort((a, b) => b.score - a.score);

    return {
      success: true,
      results: results.slice(0, limit),
      searchTime: Date.now() - startTime,
      ...(skippedMismatched ? { skippedMismatchedEmbeddings: skippedMismatched } : {}),
      embeddingBackend: queryEmb.backend
    };
  } catch (error) {
    return {
      success: false,
      results: [],
      searchTime: Date.now() - startTime,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Optimized cosine similarity
 * V8 JIT-friendly - avoids manual unrolling which can hurt performance
 * ~0.5μs per 384-dim vector comparison
 */
export function cosineSim(a: number[], b: number[]): number {
  if (!a || !b || a.length === 0 || b.length === 0) return 0;
  // Vectors from different models (e.g. a 128-dim hash fallback against
  // 384-dim MiniLM) are not comparable. Truncating to the shorter one gave
  // plausible-looking but meaningless scores; match quantizedCosineSim and
  // return 0 instead. Callers count these rows (skippedMismatchedEmbeddings).
  if (a.length !== b.length) return 0;

  let dot = 0, normA = 0, normB = 0;

  // Simple loop - V8 optimizes this well
  for (let i = 0; i < a.length; i++) {
    const ai = a[i], bi = b[i];
    dot += ai * bi;
    normA += ai * ai;
    normB += bi * bi;
  }

  // Combined sqrt for slightly better performance
  const mag = Math.sqrt(normA * normB);
  return mag === 0 ? 0 : dot / mag;
}

/**
 * List all entries from the memory database
 */
export async function listEntries(options: {
  namespace?: string;
  limit?: number;
  offset?: number;
  dbPath?: string;
  /** Internal native-mirror writes must remain plaintext, including schema migration. */
  encryptWrites?: boolean;
  /** #2073: When true, include the entry's full `content` string in each result. */
  includeContent?: boolean;
  /** ADR-323: restrict rows to these provenance types. */
  provenanceFilter?: string[];
  /** ADR-472: include each entry's embedding as int8+scale (`embeddingQ8`); at most MAX_LIST_EMBEDDINGS rows. Read-only. */
  includeEmbedding?: boolean;
  /** #4056: also return rows whose TTL has passed (with `expiresAt`). For cleanup only; normal reads hide them. */
  includeExpired?: boolean;
  /** Require entries to include all of these tags (AND). */
  tags?: string[];
  /**
   * #5065: the sql.js fallback takes no lock and never migrates; a store that
   * needs migrating is refused. For read-only tools (memory_search_unified).
   */
  readOnly?: boolean;
}): Promise<{
  success: boolean;
  entries: {
    id: string;
    key: string;
    namespace: string;
    size: number;
    accessCount: number;
    createdAt: string;
    updatedAt: string;
    /** #4056: epoch ms the row expires at; null when it never does. */
    expiresAt?: number | null;
    hasEmbedding: boolean;
    /** #2073: Present when `includeContent: true` was requested. */
    content?: string;
    provenanceType?: string;
    /** ADR-472: present when `includeEmbedding: true` and the row has a valid stored vector. */
    embeddingQ8?: EmbeddingQ8;
    /** Tag set stored with the entry (empty array when none). */
    tags?: string[];
  }[];
  total: number;
  error?: string;
}> {
  if (options.provenanceFilter?.length) {
    const invalid = options.provenanceFilter.filter(p => !isValidProvenanceType(p));
    if (invalid.length > 0) {
      return {
        success: false,
        entries: [],
        total: 0,
        error: `Invalid provenance filter value(s): ${invalid.join(', ')} — must be one of: ${PROVENANCE_TYPES.join(', ')}`,
      };
    }
  }

  // ADR-053: Try AgentDB v3 bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeListEntries(options);
    if (bridgeResult) return bridgeResult;
    const damaged = damagedDefaultStoreError(bridge, options.dbPath);
    if (damaged) return { success: false, entries: [], total: 0, error: damaged };
  }

  // Fallback: raw sql.js
  const {
    namespace,
    limit = 20,
    offset = 0,
    dbPath: customPath,
    provenanceFilter,
    tags: requiredTags,
  } = options;

  const dbPath = resolveDbPath(customPath);

  try {
    if (!fs.existsSync(dbPath)) {
      return { success: false, entries: [], total: 0, error: 'Database not found' };
    }

    // Listing can migrate/backfill the schema, so it is also a whole-image
    // writer. The newly selected native mirror may still have a live WAL.
    if (!options.readOnly) await releaseOwnNativeHandle(dbPath);
    if (await hasNativeWalSidecars(dbPath)) {
      return { success: false, entries: [], total: 0, error: await walRefusalError('read/write') };
    }

    if (options.readOnly) {
      const schemaError = await readOnlySchemaError(dbPath);
      if (schemaError) return { success: false, entries: [], total: 0, error: schemaError };
    } else {
      // Ensure schema has all required columns (migration for older DBs)
      await ensureSchemaColumns(dbPath, options);
    }

    const initSqlJs = (await import('sql.js')).default;
    const SQL = await initSqlJs();

    const fileBuffer = readFileMaybeEncrypted(dbPath, null);
    const db = new SQL.Database(fileBuffer);

    // #2120 — accept `status IS NULL` alongside `'active'`. Old DBs
    // that predate the status column may have NULL after migration.
    // See memory-bridge.ts:bridgeListEntries for full context.
    const whereClauses = [liveMemoryRowSql({ includeExpired: options.includeExpired })];
    const whereParams: string[] = [];
    if (namespace) {
      whereClauses.push('namespace = ?');
      whereParams.push(namespace);
    }
    // ADR-323: restrict to the requested provenance types. This must be
    // ANDed alongside any tags filter below, never replaced by it — dropping
    // this clause lets unverified user_claim rows leak into results that
    // are supposed to be tool_result-only.
    if (provenanceFilter?.length) {
      whereClauses.push(`provenance_type IN (${provenanceFilter.map(() => '?').join(',')})`);
      whereParams.push(...provenanceFilter);
    }
    // Tags are stored as JSON-array TEXT (e.g. `["a","b"]`). Match each
    // required tag as an exact element via SQLite's json_each so a tag of
    // `prod` can't be satisfied by a substring like `"prod` or by a
    // differently-cased value like `PROD` (LIKE is ASCII case-insensitive
    // and matches raw JSON-array bytes, not parsed array elements).
    const tagFilter = Array.isArray(requiredTags)
      ? requiredTags.filter((t): t is string => typeof t === 'string' && t.length > 0)
      : [];
    for (const tag of tagFilter) {
      whereClauses.push(`EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`);
      whereParams.push(tag);
    }
    const whereSql = whereClauses.join(' AND ');

    // `|| 100` would treat an explicit `limit: 0` as falsy and silently
    // substitute the default (returning rows instead of the requested
    // zero) — only fall back to the default when parsing genuinely failed.
    const parsedLimit = parseInt(String(limit), 10);
    const safeLimit = Number.isNaN(parsedLimit) ? 100 : parsedLimit;
    const parsedOffset = parseInt(String(offset), 10);
    const safeOffset = Number.isNaN(parsedOffset) ? 0 : parsedOffset;

    // Get total count
    const countStmt = db.prepare(`SELECT COUNT(*) as cnt FROM memory_entries WHERE ${whereSql}`);
    if (whereParams.length > 0) countStmt.bind(whereParams);
    const countRows: unknown[][] = [];
    while (countStmt.step()) {
      countRows.push(countStmt.get());
    }
    countStmt.free();
    const total = (countRows[0]?.[0] as number) || 0;

    // Get entries. ADR-472: embedding rows are capped at MAX_LIST_EMBEDDINGS.
    const listLimit = options.includeEmbedding ? Math.min(safeLimit, MAX_LIST_EMBEDDINGS) : safeLimit;
    const columns = 'id, key, namespace, content, embedding, access_count, created_at, updated_at, provenance_type, expires_at, tags';
    // #4686: page row identities first so the temporary sort B-tree does not
    // carry full content/embedding payloads for rows outside the page.
    const pagedSql = `SELECT ${columns} FROM memory_entries
       WHERE _rowid_ IN (
         SELECT _rowid_ FROM memory_entries WHERE ${whereSql}
         ORDER BY updated_at DESC LIMIT ? OFFSET ?
       )
       ORDER BY updated_at DESC`;
    const originalSql = `SELECT ${columns} FROM memory_entries WHERE ${whereSql}
       ORDER BY updated_at DESC LIMIT ? OFFSET ?`;
    let listRows: unknown[][] = [];
    const runList = (sql: string): unknown[][] => {
      const stmt = db.prepare(sql);
      try {
        stmt.bind([...whereParams, listLimit, safeOffset]);
        const rows: unknown[][] = [];
        while (stmt.step()) rows.push(stmt.get());
        return rows;
      } finally {
        stmt.free();
      }
    };
    try {
      listRows = runList(pagedSql);
    } catch {
      // Legacy WITHOUT ROWID tables have no _rowid_: keep the original query.
      listRows = runList(originalSql);
    }

    const entries: {
      id: string;
      key: string;
      namespace: string;
      size: number;
      accessCount: number;
      createdAt: string;
      updatedAt: string;
      expiresAt?: number | null;
      hasEmbedding: boolean;
      content?: string;
      provenanceType?: string;
      embeddingQ8?: EmbeddingQ8;
      tags?: string[];
    }[] = [];

    for (const row of listRows) {
      const [id, key, ns, content, embedding, accessCount, createdAt, updatedAt, provenanceTypeVal, expiresAtVal, tagsJson] = row as [
        string, string, string, string, string | null, number, string, string, string | null, number | null, string | null
      ];
      let tags: string[] = [];
      if (tagsJson) {
        try {
          const parsed = JSON.parse(tagsJson);
          if (Array.isArray(parsed)) {
            tags = parsed.filter((t): t is string => typeof t === 'string');
          }
        } catch { /* invalid tags JSON */ }
      }
      const entry: {
        id: string;
        key: string;
        namespace: string;
        size: number;
        accessCount: number;
        createdAt: string;
        updatedAt: string;
        expiresAt?: number | null;
        hasEmbedding: boolean;
        content?: string;
        provenanceType?: string;
        embeddingQ8?: EmbeddingQ8;
        tags?: string[];
      } = {
        // #2073: don't truncate id when content is requested — callers
        // (notably memory_export) need the full id to round-trip via import.
        id: options.includeContent ? String(id) : String(id).substring(0, 20),
        key: key || String(id).substring(0, 15),
        namespace: ns || 'default',
        size: (content || '').length,
        accessCount: accessCount || 0,
        createdAt: createdAt || new Date().toISOString(),
        updatedAt: updatedAt || new Date().toISOString(),
        expiresAt: expiresAtVal ?? null,
        hasEmbedding: !!embedding && embedding.length > 10,
        provenanceType: provenanceTypeVal || 'unknown',
        tags,
      };
      if (options.includeContent) {
        entry.content = content || '';
      }
      if (options.includeEmbedding) {
        const q8 = encodeEmbeddingQ8(embedding);
        if (q8) entry.embeddingQ8 = q8;
      }
      entries.push(entry);
    }

    db.close();

    return { success: true, entries, total };
  } catch (error) {
    return {
      success: false,
      entries: [],
      total: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Get a specific entry from the memory database
 */
export async function getEntry(options: {
  key: string;
  namespace?: string;
  dbPath?: string;
}): Promise<{
  success: boolean;
  found: boolean;
  entry?: {
    id: string;
    key: string;
    namespace: string;
    content: string;
    accessCount: number;
    createdAt: string;
    updatedAt: string;
    hasEmbedding: boolean;
    tags: string[];
  };
  error?: string;
}> {
  // ADR-053: Try AgentDB v3 bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeGetEntry(options);
    if (bridgeResult) return bridgeResult;
    const damaged = damagedDefaultStoreError(bridge, options.dbPath);
    if (damaged) return { success: false, found: false, error: damaged };
  }

  // Fallback: raw sql.js
  const {
    key,
    namespace = 'default',
    dbPath: customPath
  } = options;

  const dbPath = resolveDbPath(customPath);

  try {
    if (!fs.existsSync(dbPath)) {
      return { success: false, found: false, error: 'Database not found' };
    }

    // #4734: a get is a pure READ. It no longer bumps access_count nor
    // export/rewrites the whole sql.js image — doing so made every read a
    // full-image write that serialised on the exclusive memory.db lock and lost
    // writes under concurrent readers. It is now lock-free like listEntries /
    // searchEntries: writeFileAtomic's rename() keeps every reader on a complete
    // image, and ensureSchemaColumns self-locks only if it must ALTER/backfill.
    // access_count stays display-only (response returns stored+1); it is never
    // consulted for eviction/decay, so skipping the persistent bump is safe.
    //
    // #2735 — still refuse while a native WAL connection holds an uncommitted
    // transaction: reading a snapshot a live writer is mid-commit would expose
    // stale data. releaseOwnNativeHandle drops our own idle handle first.
    await releaseOwnNativeHandle(dbPath);
    if (await hasNativeWalSidecars(dbPath)) {
      return {
        success: false,
        found: false,
        error: await walRefusalError('read/write', options.dbPath),
      };
    }

    // Ensure schema has all required columns (migration for older DBs).
    // This self-locks internally only when it actually has to ALTER/backfill;
    // on a healthy DB it is a plain read. See ensureSchemaColumns (#2878).
    await ensureSchemaColumns(dbPath);

    const initSqlJs = (await import('sql.js')).default;
    const SQL = await initSqlJs();

    const fileBuffer = readFileMaybeEncrypted(dbPath, null);
    const db = new SQL.Database(fileBuffer);

    // Find entry by key
    const getStmt = db.prepare(`
      SELECT id, key, namespace, content, embedding, access_count, created_at, updated_at, tags
      FROM memory_entries
      WHERE ${liveMemoryRowSql()}
        AND key = ?
        AND namespace = ?
      LIMIT 1
    `);
    getStmt.bind([key, namespace]);
    const getRows: unknown[][] = [];
    while (getStmt.step()) {
      getRows.push(getStmt.get());
    }
    getStmt.free();
    const result = getRows.length > 0 ? [{ values: getRows }] : [];

    if (!result[0]?.values?.[0]) {
      db.close();
      return { success: true, found: false };
    }

    const [id, entryKey, ns, content, embedding, accessCount, createdAt, updatedAt, tagsJson] = result[0].values[0] as [
      string, string, string, string, string | null, number, string, string, string | null
    ];

    // Read-only: do NOT bump access_count or re-persist the image (#4734).
    // The response below still returns accessCount = stored + 1 for display.
    db.close();

    let tags: string[] = [];
    if (tagsJson) {
      try {
        tags = JSON.parse(tagsJson);
      } catch {
        // Invalid JSON
      }
    }

    return {
      success: true,
      found: true,
      entry: {
        id: String(id),
        key: entryKey || String(id),
        namespace: ns || 'default',
        content: content || '',
        accessCount: (accessCount || 0) + 1,
        createdAt: createdAt || new Date().toISOString(),
        updatedAt: updatedAt || new Date().toISOString(),
        hasEmbedding: !!embedding && embedding.length > 10,
        tags
      }
    };
  } catch (error) {
    return {
      success: false,
      found: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * Delete a memory entry by key and namespace
 * Issue #980: Properly supports namespaced entries
 */
export async function deleteEntry(options: {
  key: string;
  namespace?: string;
  dbPath?: string;
  /** Internal native-mirror writes must remain plaintext, including schema migration. */
  encryptWrites?: boolean;
}): Promise<{
  success: boolean;
  deleted: boolean;
  key: string;
  namespace: string;
  remainingEntries: number;
  error?: string;
}> {
  // ADR-053: Try AgentDB v3 bridge first
  const bridge = await getBridge();
  if (bridge) {
    const bridgeResult = await bridge.bridgeDeleteEntry(options);
    if (bridgeResult) {
      // #1122: Bridge path must also invalidate the in-memory HNSW index.
      // Without this, deleted vectors remain as ghost entries in search results.
      if (bridgeResult.deleted && hnswIndex?.entries) {
        removeHNSWEntriesByKey(options.key, options.namespace ?? 'default');
      }
      return bridgeResult;
    }
    const damaged = damagedDefaultStoreError(bridge, options.dbPath);
    if (damaged) {
      return {
        success: false, deleted: false, key: options.key,
        namespace: options.namespace ?? 'default', remainingEntries: 0, error: damaged,
      };
    }
  }

  // Fallback: raw sql.js
  const {
    key,
    namespace = 'default',
    dbPath: customPath
  } = options;

  const dbPath = resolveDbPath(customPath);

  try {
    if (!fs.existsSync(dbPath)) {
      return {
        success: false,
        deleted: false,
        key,
        namespace,
        remainingEntries: 0,
        error: 'Database not found'
      };
    }

    // #2735 — see storeEntry's identical gate for the corruption mechanism
    // this closes.
    await releaseOwnNativeHandle(dbPath);
    if (await hasNativeWalSidecars(dbPath)) {
      return {
        success: false,
        deleted: false,
        key,
        namespace,
        remainingEntries: 0,
        error: await walRefusalError('write', options.dbPath),
      };
    }

    // #2878: whole-image read-modify-write — without the lock a concurrent
    // writer's flush resurrects the row this call just tombstoned.
    return await withMemoryDbLock(dbPath, async () => {
      // Ensure schema has all required columns (migration for older DBs)
      await ensureSchemaColumns(dbPath, options);

      const initSqlJs = (await import('sql.js')).default;
      const SQL = await initSqlJs();

      const fileBuffer = readFileMaybeEncrypted(dbPath, null);
      const db = new SQL.Database(fileBuffer);

      // #3785: zero the old cells as well as the live row. Without
      // secure_delete, UPDATE leaves the previous text in SQLite free pages,
      // so the "deleted" value is still recoverable from the file image.
      db.run('PRAGMA secure_delete = ON');

      // Check if entry exists first
      const checkStmt = db.prepare(`
        SELECT id FROM memory_entries
        WHERE ${ACTIVE_MEMORY_ROW_SQL}
          AND key = ?
          AND namespace = ?
        LIMIT 1
      `);
      checkStmt.bind([key, namespace]);
      const checkRows: unknown[][] = [];
      while (checkStmt.step()) {
        checkRows.push(checkStmt.get());
      }
      checkStmt.free();
      const checkResult = checkRows.length > 0 ? [{ values: checkRows }] : [];

      if (!checkResult[0]?.values?.[0]) {
        // Get remaining count before closing
        const countResult = db.exec(`SELECT COUNT(*) FROM memory_entries WHERE ${ACTIVE_MEMORY_ROW_SQL}`);
        const remainingEntries = countResult[0]?.values?.[0]?.[0] as number || 0;
        db.close();
        return {
          success: true,
          deleted: false,
          key,
          namespace,
          remainingEntries,
          error: `Key '${key}' not found in namespace '${namespace}'`
        };
      }

      // Soft delete by setting status to 'deleted'. Scrub the payload, not
      // only the vector: a tombstone that keeps `content` on disk still
      // exposes deleted data to anyone who opens the SQLite file. `content`
      // is NOT NULL, so use the empty string rather than SQL NULL.
      db.run(`
        UPDATE memory_entries
        SET status = 'deleted',
            content = '',
            embedding = NULL,
            embedding_model = NULL,
            embedding_dimensions = NULL,
            tags = NULL,
            metadata = NULL,
            updated_at = strftime('%s', 'now') * 1000
        WHERE key = ?
          AND namespace = ?
          AND ${ACTIVE_MEMORY_ROW_SQL}
      `, [key, namespace]);

      // Get remaining count
      const countResult = db.exec(`SELECT COUNT(*) FROM memory_entries WHERE ${ACTIVE_MEMORY_ROW_SQL}`);
      const remainingEntries = countResult[0]?.values?.[0]?.[0] as number || 0;

      // Save updated database
      const data = db.export();
      writeDbImagePreservingFormat(dbPath, data, { encrypt: options.encryptWrites ?? true });

      db.close();

      // Clean up in-memory HNSW index so ghost vectors don't appear in searches.
      // Remove the entry from the HNSW entries map and invalidate the index.
      // The next search will rebuild the HNSW index from the remaining DB rows.
      if (hnswIndex?.entries) removeHNSWEntriesByKey(key, namespace);

      return {
        success: true,
        deleted: true,
        key,
        namespace,
        remainingEntries
      };
    });
  } catch (error) {
    return {
      success: false,
      deleted: false,
      key,
      namespace,
      remainingEntries: 0,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

// #2666 — Namespace reconciliation ("reaping"). `deleteEntry` above only ever
// soft-deletes (UPDATE ... SET status='deleted'), and the row's (namespace,
// key) stays occupied against the UNIQUE(namespace, key) constraint — a
// caller that needs a namespace to be genuinely empty (e.g. a plugin
// rebuilding its whole index after a source file was deleted, so a stale
// row would otherwise survive forever with no dangling-ref/cycle signal to
// ever catch it) has no way to get there through the public CLI/MCP surface.
// `purgeNamespace` is a real `DELETE FROM memory_entries WHERE namespace = ?`
// — irreversible, namespace-scoped, and lock-protected against a second
// concurrent purge/delete on the same db file (see withMemoryDbLock below).
//
// This does NOT fully close #2621 (a concurrent daemon/MCP server already
// mid read-modify-write on the sql.js fallback path can still flush an
// older in-memory image after this purge commits, resurrecting rows) — that
// requires every memory.db writer to respect the same lock, which is a
// larger change than this namespace-reconcile primitive. The lock here
// bounds the race to "another purge/delete running at the same instant",
// which is the concrete case this feature needs to be safe against.

const MEMORY_DB_LOCK_STALE_MS = 10_000;
const MEMORY_DB_LOCK_UNVERIFIABLE_STALE_MS = 5 * 60_000;
const MEMORY_DB_LOCK_ACQUIRE_TIMEOUT_MS = 15_000;
const MEMORY_DB_LOCK_IDENTITY = (() => {
  let pidns: string | undefined;
  let boot: string | undefined;
  if (process.platform === 'linux') {
    try {
      pidns = fs.readlinkSync('/proc/self/ns/pid');
      boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch { /* missing Linux identity requires the longer stale lease */ }
  }
  return { host: hostname(), platform: process.platform, pidns, boot };
})();

interface MemoryDbLockSnapshot {
  content: string;
  mtimeMs: number;
  dev: number;
  ino: number;
}

function readMemoryDbLock(lockFile: string): MemoryDbLockSnapshot | undefined {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(lockFile).isFile()) return undefined;
    fd = fs.openSync(lockFile, fs.constants.O_RDONLY
      | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024) return undefined;
    const buffer = Buffer.alloc(1025);
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (size > 1024) return undefined;
    return { content: buffer.toString('utf8', 0, size), mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function memoryDbLockOwnerState(content: string): 'live' | 'dead' | 'unknown' {
  try {
    const owner = JSON.parse(content);
    // A PID alone (including the legacy format) cannot identify an owner
    // across hosts, kernel boots or container PID namespaces.
    if (!owner || owner.host !== MEMORY_DB_LOCK_IDENTITY.host
      || owner.platform !== MEMORY_DB_LOCK_IDENTITY.platform
      || owner.pidns !== MEMORY_DB_LOCK_IDENTITY.pidns
      || owner.boot !== MEMORY_DB_LOCK_IDENTITY.boot) return 'unknown';
    if (process.platform === 'linux'
      && (!MEMORY_DB_LOCK_IDENTITY.pidns || !MEMORY_DB_LOCK_IDENTITY.boot)) return 'unknown';
    const pid = owner.pid;
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return 'unknown';
    try {
      process.kill(pid, 0);
      return 'live';
    } catch (error) {
      // EPERM and unexpected probe failures are not evidence of a dead owner.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM') return 'live';
      return code === 'ESRCH' ? 'dead' : 'unknown';
    }
  } catch {
    return 'unknown';
  }
}

function memoryDbLockCanBeReclaimed(snapshot: MemoryDbLockSnapshot): boolean {
  const age = Date.now() - snapshot.mtimeMs;
  if (age <= MEMORY_DB_LOCK_STALE_MS) return false;
  // A live owner renews every few seconds, so five minutes without renewal
  // means the owner is gone even when its PID still answers: the PID may have
  // been reused by an unrelated process, or (on macOS/Windows, which have no
  // boot id) the lock may predate a reboot. The same lease covers owners whose
  // PID cannot be scoped to this host/boot/namespace.
  if (age > MEMORY_DB_LOCK_UNVERIFIABLE_STALE_MS) return true;
  // Inside the lease, only a verifiably dead owner may be taken over. A live
  // owner whose event loop is briefly blocked keeps its lock.
  return memoryDbLockOwnerState(snapshot.content) === 'dead';
}

function sameMemoryDbLock(a: MemoryDbLockSnapshot | undefined, b: MemoryDbLockSnapshot): boolean {
  return a?.dev === b.dev && a.ino === b.ino && a.content === b.content && a.mtimeMs === b.mtimeMs;
}

function removeExpiredMemoryDbLockFile(file: string): void {
  const snapshot = readMemoryDbLock(file);
  // Same rule as the main lock: a provably dead owner's guard or candidate is
  // removable once the short stale window passes, not only after the lease.
  if (!snapshot || !memoryDbLockCanBeReclaimed(snapshot)) return;
  try {
    if (sameMemoryDbLock(readMemoryDbLock(file), snapshot)) fs.unlinkSync(file);
  } catch { /* already removed or replaced */ }
}

function cleanupMemoryDbLockCandidates(lockFile: string): void {
  const prefix = `${path.basename(lockFile)}.`;
  try {
    for (const name of fs.readdirSync(path.dirname(lockFile))) {
      if (name.startsWith(prefix)
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i.test(name.slice(prefix.length))) {
        removeExpiredMemoryDbLockFile(path.join(path.dirname(lockFile), name));
      }
    }
  } catch { /* candidate cleanup must not prevent acquiring the lock */ }
}

/** Returns a separate descriptor only when hard-link publication is unavailable. */
function publishMemoryDbLock(ownerFile: string, target: string, ownership: string): number | undefined {
  try {
    fs.linkSync(ownerFile, target);
    return undefined;
  } catch (error) {
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
  // Preserve the original O_EXCL protocol on filesystems without hard links.
  // A crash before writing ownership leaves an empty file recoverable by lease.
  const fd = fs.openSync(target, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, ownership);
    return fd;
  } catch (error) {
    const owned = fs.fstatSync(fd);
    fs.closeSync(fd);
    try {
      const current = fs.lstatSync(target);
      if (current.dev === owned.dev && current.ino === owned.ino) fs.unlinkSync(target);
    } catch { /* already removed or replaced */ }
    throw error;
  }
}

function reclaimStaleMemoryDbLock(lockFile: string, ownerFile: string, ownership: string): boolean {
  const previous = readMemoryDbLock(lockFile);
  if (!previous || !memoryDbLockCanBeReclaimed(previous)) return false;

  // Only one reclaimer may inspect and unlink an orphan at a time. Without
  // this guard, a second reclaimer could unlink the first successor's lock.
  const guard = `${lockFile}.reclaim`;
  let guardFd: number | undefined;
  try {
    guardFd = publishMemoryDbLock(ownerFile, guard, ownership);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') removeExpiredMemoryDbLockFile(guard);
    return false;
  }
  try {
    // Another reclaimer may have installed a successor while we waited. Read
    // again under our guard and preserve renewed or replaced lock inodes.
    const current = readMemoryDbLock(lockFile);
    if (!current || !sameMemoryDbLock(current, previous) || !memoryDbLockCanBeReclaimed(current)) return false;
    if (readMemoryDbLock(guard)?.content !== ownership
      || !sameMemoryDbLock(readMemoryDbLock(lockFile), current)) return false;
    fs.unlinkSync(lockFile);
    return true;
  } catch {
    return false;
  } finally {
    if (guardFd !== undefined) fs.closeSync(guardFd);
    try { if (readMemoryDbLock(guard)?.content === ownership) fs.unlinkSync(guard); } catch { /* preserve a replacement */ }
  }
}

function delayMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Locks this call stack already holds, keyed by resolved db path. #2878: the
 * mutators below call each other (every one runs `ensureSchemaColumns`, which
 * takes the same lock), and an O_EXCL lock is not reentrant — a nested
 * acquire would spin against our own lock file until the acquire timeout and
 * then throw. AsyncLocalStorage lets a nested acquire recognise the lock as
 * already held and run inline, while genuinely independent callers (separate
 * `Promise.all` branches, separate processes) still contend normally.
 */
const heldMemoryDbLocks = new AsyncLocalStorage<ReadonlySet<string>>();

/**
 * Advisory exclusive lock scoped to a single memory.db file (`<dbPath>.lock`),
 * renewed while held and reclaimed after a scoped owner exits, or after five
 * minutes without renewal when its identity cannot be verified. Hard links
 * publish complete metadata atomically; O_EXCL is used where unavailable.
 *
 * #2878: sql.js persists by rewriting the whole database image, so every
 * `load → mutate → export → write` sequence is a read-modify-write that a
 * concurrent writer can clobber — both callers report success and the loser's
 * rows vanish, with `PRAGMA integrity_check` still clean. Every such sequence
 * in this module now runs inside this lock. It is advisory, so it still
 * cannot coordinate against a writer that bypasses this module entirely
 * (a native WAL connection — see hasNativeWalSidecars).
 */
export async function withMemoryDbLock<T>(dbPath: string, fn: () => Promise<T> | T): Promise<T> {
  // Callers spell the same file both ways (`storeEntry` resolves, `getEntry`
  // does not), and a symlink is a second spelling of its target (#5664).
  // Canonicalise, or two spellings would take two different locks and
  // serialize against nothing.
  const resolved = canonicalizePath(dbPath);
  const held = heldMemoryDbLocks.getStore();
  if (held?.has(resolved)) return await fn();

  const nested = new Set(held ?? []);
  nested.add(resolved);

  const lockFile = `${resolved}.lock`;
  cleanupMemoryDbLockCandidates(lockFile);
  removeExpiredMemoryDbLockFile(`${lockFile}.reclaim`);
  const token = randomUUID();
  const ownership = JSON.stringify({ ...MEMORY_DB_LOCK_IDENTITY, pid: process.pid, token });
  const ownerFile = `${lockFile}.${token}.tmp`;
  const fd = fs.openSync(ownerFile, 'wx', 0o600);
  const deadline = Date.now() + MEMORY_DB_LOCK_ACQUIRE_TIMEOUT_MS;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let acquired = false;
  let lockFd: number | undefined;
  try {
    // Publish fully initialized ownership atomically. A crash while writing
    // the unique candidate must not leave an empty, unrecoverable lock file.
    fs.writeFileSync(fd, ownership);
    for (;;) {
      try {
        lockFd = publishMemoryDbLock(ownerFile, lockFile, ownership);
        acquired = true;
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw e;
        if (reclaimStaleMemoryDbLock(lockFile, ownerFile, ownership)) continue;
        if (Date.now() > deadline) {
          const guard = `${lockFile}.reclaim`;
          const recovery = fs.existsSync(guard)
            ? `; inspect the recorded owner of ${guard} and confirm no reclamation is active before manual recovery`
            : '; inspect the recorded owner before manual recovery';
          throw new Error(`timed out acquiring memory.db lock: ${lockFile}${recovery}`);
        }
        await delayMs(25);
      }
    }
    heartbeat = setInterval(() => {
      // Refresh the inode we opened, never a replacement at the same path.
      const now = new Date();
      try { fs.futimesSync(lockFd ?? fd, now, now); } catch { /* PID probing still protects a live owner */ }
    }, Math.floor(MEMORY_DB_LOCK_STALE_MS / 3));
    heartbeat.unref();
    return await heldMemoryDbLocks.run(nested, fn);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (lockFd !== undefined) fs.closeSync(lockFd);
    fs.closeSync(fd);
    try { if (acquired && readMemoryDbLock(lockFile)?.content === ownership) fs.unlinkSync(lockFile); } catch { /* already gone or replaced */ }
    try { fs.unlinkSync(ownerFile); } catch { /* already gone */ }
  }
}

export async function purgeNamespace(options: {
  namespace: string;
  dbPath?: string;
  /** Internal native-mirror writes must remain plaintext, including schema migration. */
  encryptWrites?: boolean;
}): Promise<{
  success: boolean;
  deletedCount: number;
  remainingEntries: number;
  error?: string;
}> {
  const { namespace, dbPath: customPath } = options;

  // #3570: the same validator store, import and export use, so any namespace
  // that can be written can also be purged (`team:alice` included).
  const vNs = validateIdentifier(namespace, 'namespace');
  if (!vNs.valid) {
    return { success: false, deletedCount: 0, remainingEntries: 0, error: `Invalid namespace: ${vNs.error}` };
  }

  const dbPath = resolveDbPath(customPath);

  return withMemoryDbLock(dbPath, async () => {
    // ADR-053: try the AgentDB v3 bridge first — a real SQLite handle, so
    // the DELETE is a genuine transactional statement, not a whole-file
    // read/mutate/rewrite.
    const bridge = await getBridge();
    if (bridge) {
      const bridgeResult = await bridge.bridgePurgeNamespace({ namespace, dbPath });
      if (bridgeResult) {
        if (bridgeResult.deletedCount > 0 && hnswIndex?.entries) {
          for (const [id, entry] of hnswIndex.entries) {
            if (((entry as any)?.namespace ?? 'default') === namespace) hnswIndex.entries.delete(id);
          }
          saveHNSWMetadata();
          rebuildSearchIndex();
        }
        return bridgeResult;
      }
    }

    // Fallback: raw sql.js, same whole-file read/mutate/rewrite shape as
    // deleteEntry's fallback path above (and the same encryption handling).
    try {
      if (!fs.existsSync(dbPath)) {
        return { success: false, deletedCount: 0, remainingEntries: 0, error: 'Database not found' };
      }

      // Recheck at mutation time even when the CLI already read a preview.
      await releaseOwnNativeHandle(dbPath);
      if (await hasNativeWalSidecars(dbPath)) {
        return { success: false, deletedCount: 0, remainingEntries: 0, error: await walRefusalError('write') };
      }

      await ensureSchemaColumns(dbPath, options);

      const initSqlJs = (await import('sql.js')).default;
      const SQL = await initSqlJs();

      const fileBuffer = readFileMaybeEncrypted(dbPath, null);
      const db = new SQL.Database(fileBuffer);

      // #3785: purge is advertised as irreversible; zero free pages too.
      db.run('PRAGMA secure_delete = ON');

      const beforeResult = db.exec(`SELECT COUNT(*) FROM memory_entries WHERE namespace = ?`, [namespace]);
      const deletedCount = (beforeResult[0]?.values?.[0]?.[0] as number) || 0;

      db.run(`DELETE FROM memory_entries WHERE namespace = ?`, [namespace]);

      const countResult = db.exec(`SELECT COUNT(*) FROM memory_entries WHERE status = 'active'`);
      const remainingEntries = (countResult[0]?.values?.[0]?.[0] as number) || 0;

      const data = db.export();
      writeDbImagePreservingFormat(dbPath, data, { encrypt: options.encryptWrites ?? true });
      db.close();

      if (deletedCount > 0 && hnswIndex?.entries) {
        for (const [id, entry] of hnswIndex.entries) {
          if (((entry as any)?.namespace ?? 'default') === namespace) hnswIndex.entries.delete(id);
        }
        saveHNSWMetadata();
        rebuildSearchIndex();
      }

      return { success: true, deletedCount, remainingEntries };
    } catch (error) {
      return {
        success: false,
        deletedCount: 0,
        remainingEntries: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

export default {
  initializeMemoryDatabase,
  checkMemoryInitialization,
  checkAndMigrateLegacy,
  ensureSchemaColumns,
  applyTemporalDecay,
  loadEmbeddingModel,
  generateEmbedding,
  verifyMemoryInit,
  storeEntry,
  searchEntries,
  listEntries,
  getEntry,
  deleteEntry,
  purgeNamespace,
  withMemoryDbLock,
  rebuildSearchIndex,
  MEMORY_SCHEMA_V3,
  getInitialMetadata
};
