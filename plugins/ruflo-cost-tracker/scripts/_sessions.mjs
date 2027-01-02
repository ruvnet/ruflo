// _sessions.mjs — shared session-loader for the cost-tracking namespace.
//
// Iter 73 consolidation. Six analytics scripts (anomaly, burn, conversation,
// counterfactual, projection, budget) previously duplicated identical
// boilerplate for reading sessions from the `cost-tracking` namespace.
// This module is the single source of truth. Math is byte-identical to
// the per-script copies it replaces.
//
// CONTRACT
//   - `memoryListSessionKeys(ns)`      → keys starting with `session-` only
//   - `memoryListAllKeys(ns)`          → ALL keys in namespace (for non-session lookups)
//   - `memoryRetrieve(ns, key)`        → parsed JSON value, or null on failure
//   - `loadSessions(ns)`               → array of session records (filters out nulls)
//   - `sessionTs(rec)`                 → ms-since-epoch from capturedAt|endedAt|startedAt
//   - `parseDurationMs(spec)`          → ms for "Nh"/"Nd"/"Nw"/"Nm"; null on parse fail

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnNpxSync } from './_npx.mjs';

const CLI_PKG = process.env.CLI_CORE === '1'
  ? '@claude-flow/cli-core@alpha'
  : '@claude-flow/cli@latest';

/** One-line description of a failed CLI call, with its stderr. */
export function cliFailure(what, r) {
  const detail = (r.error?.message || String(r.stderr || '')).trim().split('\n').slice(-3).join(' ').slice(0, 300);
  return `${what} failed (exit ${r.status ?? 'none'})${detail ? `: ${detail}` : ''}`;
}

// Without --limit, `memory list` returns only the newest 20 rows (cli-core: 100),
// so totals stopped at 20 sessions and an older budget row was not found.
// maxBuffer: Node's 1 MB default is too small for a few thousand rows.
const LIST_LIMIT = '1000000';
const LIST_MAX_BUFFER = 256 * 1024 * 1024;

export function memoryListAllKeys(namespace) {
  const r = spawnNpxSync([
    CLI_PKG, 'memory', 'list',
    '--namespace', namespace, '--limit', LIST_LIMIT, '--format', 'json',
  ], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', maxBuffer: LIST_MAX_BUFFER, shell: process.platform === 'win32' });
  // A fresh namespace lists [] with exit 0, so a non-zero exit is a real
  // failure (e.g. a broken npx install, #4711). Reporting it as "no data"
  // made a budget check say "no budget set".
  if (r.status !== 0) throw new Error(cliFailure('memory list', r));
  const m = /\[[\s\S]*\]/.exec(r.stdout || '');
  if (!m) return [];
  let entries;
  // A list that was cut off is a failed read, not an empty namespace.
  try { entries = JSON.parse(m[0]); } catch { throw new Error('memory list returned unreadable JSON'); }
  return entries
    .map((e) => e.key)
    .filter((k) => typeof k === 'string');
}

export function memoryListSessionKeys(namespace) {
  return memoryListAllKeys(namespace).filter((k) => k.startsWith('session-'));
}

export function memoryRetrieve(namespace, key) {
  const r = spawnNpxSync([
    CLI_PKG, 'memory', 'retrieve',
    '--namespace', namespace, '--key', key, '--value-only',
  ], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', shell: process.platform === 'win32' });
  if (r.status !== 0) return null;
  try { return JSON.parse((r.stdout || '').trim()); } catch { return null; }
}

export function loadSessions(namespace) {
  // One `memory export` reads every row with its value. Retrieving each key
  // costs one CLI process per session (about 0.5 s each), which made a check
  // over a long history take minutes once the 20-row list cap was lifted.
  const exported = memoryExportValues(namespace);
  if (exported) {
    const records = [];
    for (const [key, value] of exported) {
      if (!key.startsWith('session-')) continue;
      try { const rec = JSON.parse(value); if (rec) records.push(rec); } catch { /* same as a failed retrieve */ }
    }
    return records;
  }
  // The export path is unavailable (older CLI, or a failed export): read key by key.
  const keys = memoryListSessionKeys(namespace);
  const records = [];
  for (const k of keys) {
    const rec = memoryRetrieve(namespace, k);
    if (rec) records.push(rec);
  }
  return records;
}

/**
 * Every [key, value] in a namespace from a single `memory export`, or null
 * when the export cannot be used (the caller then falls back to retrieve).
 */
export function memoryExportValues(namespace) {
  let dir;
  try {
    dir = mkdtempSync(join(tmpdir(), 'ruflo-cost-'));
    const file = join(dir, 'export.json');
    const r = spawnNpxSync([
      CLI_PKG, 'memory', 'export', '--namespace', namespace, '--output', file,
    ], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', shell: process.platform === 'win32' });
    if (r.status !== 0) return null;
    const doc = JSON.parse(readFileSync(file, 'utf-8'));
    if (!doc || !Array.isArray(doc.entries)) return null;
    if (typeof doc.count === 'number' && doc.count !== doc.entries.length) return null;
    return doc.entries
      .filter((e) => e && typeof e.key === 'string' && typeof e.value === 'string' && (e.namespace ?? namespace) === namespace)
      .map((e) => [e.key, e.value]);
  } catch {
    return null;
  } finally {
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
  }
}

export function sessionTs(rec) {
  const t = rec.capturedAt || rec.endedAt || rec.startedAt;
  return t ? new Date(t).getTime() : 0;
}

export function parseDurationMs(spec) {
  const m = /^(\d+)([hdwm])$/.exec(spec);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  const unit = { h: 3600_000, d: 86400_000, w: 7 * 86400_000, m: 30 * 86400_000 }[m[2]];
  return unit ? n * unit : null;
}
