#!/usr/bin/env node
// ADR index reconciler for the ruflo-adr plugin (#2666, #5666).
//
// import.mjs is convergence-only: it upserts what's on disk into
// `adr-patterns`/`adr-edges`, but has no way to remove a row whose source
// ADR file was deleted (or an edge line that was deleted from a surviving
// file) — that row survives every future import, and adr-verify.mjs
// certifies the resulting graph as "healthy" because an orphan row has no
// dangling ref and forms no cycle. See issue #2666 for the full analysis.
//
// Reconcile in an order that never leaves the index empty (#5666):
//   1. Upsert every ADR record and relationship edge currently on disk. A
//      store updates an existing key, so the old index stays readable the
//      whole time; stopping here leaves old plus new rows, never nothing.
//   2. List both namespaces in full (lib/list-namespace.mjs refuses a
//      partial or malformed read) and delete only the keys that no longer
//      have an ADR file or relationship line. `memory delete` hides the row
//      from list and search, and a later store of the same key revives it
//      (upsert is the default, #2594).
//   3. Re-list and assert that each namespace holds exactly the expected
//      keys — a tally of "ok" store calls cannot see a concurrent writer
//      resurrecting or dropping rows (#2621); a fresh read can.
//
// Step 2 is skipped entirely, and the script exits 1, if any store in step 1
// failed or either namespace could not be read completely: removing rows is
// only safe once the new index is known to be complete.
//
// Earlier versions purged both namespaces first and then stored, so an
// interrupted or failing run left the index empty (#5666).
//
// Usage:
//   node scripts/reindex.mjs                         # rebuild, markdown summary
//   REINDEX_FORMAT=json node scripts/reindex.mjs      # JSON summary
//   REINDEX_DRY_RUN=1 node scripts/reindex.mjs        # report only, nothing stored or removed
//   ADR_ROOT=/path/to/repo node scripts/reindex.mjs   # override scan + db root (default: cwd)
//
// #2621 caveat: a daemon or MCP server mid a sql.js-fallback
// read-modify-write cycle can still flush an older image afterward. Re-run
// this script if that ever happens; the post-condition check will say so.

import { findAdrs, parseAdr } from './lib/parse-adrs.mjs';
import {
  CLI_PKG,
  adrRecordKey,
  adrRecordValue,
  edgeKey,
  edgeValue,
  memoryStoreArgs,
  uniqueEdges,
} from './lib/index-records.mjs';
import { spawnCliSync } from './lib/ruflo-cli.mjs';
import { listNamespace } from './lib/list-namespace.mjs';
import { projectRoot } from './lib/project-root.mjs';
import { resolve } from 'node:path';

// #2781: unify on the default CLI so the reindex writer and the default
// `ruflo memory search` reader hit the same store. See import.mjs for the
// full rationale. #3558: every call below prefers an installed ruflo CLI over
// npx (lib/ruflo-cli.mjs), the same resolution import.mjs and verify.mjs use.
if (process.env.CLI_CORE === '1') {
  console.warn(
    '[ruflo-adr] warning: CLI_CORE=1 is ignored — writing to the default ' +
    "`@claude-flow/cli@latest` store so `ruflo memory search` can find the records (#2781).",
  );
}

const ROOT = resolve(process.env.ADR_ROOT || process.cwd());
// The project whose memory the CLI writes to (#5705). It can be an ancestor
// of ROOT, and then its index also holds ADRs this scan never sees.
const DB_ROOT = projectRoot(ROOT);
const dryRun = process.env.REINDEX_DRY_RUN === '1';
const fmt = process.env.REINDEX_FORMAT || 'markdown';
const READ_TIMEOUT_MS = Math.min(120_000, Math.max(100,
  Number(process.env.ADR_REINDEX_TIMEOUT_MS) || 60_000));

const NAMESPACES = ['adr-patterns', 'adr-edges'];

function memoryStore(namespace, key, value) {
  // Same argv-encoding note as import.mjs: `--flag=value` avoids npm's
  // non-ASCII-leading-dash argv rejection on em-dash titles (#2474 Bug 1).
  const r = spawnCliSync(
    memoryStoreArgs(namespace, key, value),
    { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', cwd: ROOT },
  );
  if (r.status !== 0) return 'error: ' + (r.stderr || r.stdout || '').slice(0, 100);
  return 'ok';
}

function memoryDelete(namespace, key) {
  const r = spawnCliSync([
    CLI_PKG, 'memory', 'delete',
    `--namespace=${namespace}`, `--key=${key}`, '--force',
  ], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', cwd: ROOT });
  if (r.status !== 0) return 'error: ' + (r.stderr || r.stdout || '').slice(0, 100);
  return 'ok';
}

const readNamespace = (ns) => listNamespace(ns, { root: ROOT, timeoutMs: READ_TIMEOUT_MS });

const files = findAdrs(ROOT);
const adrs = files.map((f) => parseAdr(f, ROOT));
const parsedEdges = [];
for (const a of adrs) parsedEdges.push(...a.links);
const allEdges = uniqueEdges(parsedEdges);

const expected = {
  'adr-patterns': new Set(adrs.map(adrRecordKey)),
  'adr-edges': new Set(allEdges.map(edgeKey)),
};

const result = {
  scannedRoot: ROOT,
  total: adrs.length,
  edges: allEdges.length,
  dryRun,
  storedRecords: 0,
  storedEdges: 0,
  stale: { 'adr-patterns': [], 'adr-edges': [] },
  removed: { 'adr-patterns': 0, 'adr-edges': 0 },
  staleRemovalSkipped: null,
  errors: [],
  postCondition: null,
  refused: null,
};

// #5705: removing rows is only safe when the scan covers every ADR the index
// can hold. Below the project root, every ADR outside the scan would look
// deleted; with no ADR file at all, the whole index would go. Refuse before
// storing or removing anything, and exit 1.
if (ROOT !== DB_ROOT) {
  result.refused = `the scan root ${ROOT} is inside the project ${DB_ROOT}, whose memory also holds ADRs outside the scan. Run reindex from ${DB_ROOT}, or set ADR_ROOT=${DB_ROOT}`;
} else if (adrs.length === 0 && process.env.REINDEX_ALLOW_EMPTY !== '1') {
  result.refused = `no ADR files found under ${ROOT}, so every indexed ADR would be removed. Set REINDEX_ALLOW_EMPTY=1 to empty the index on purpose`;
}
if (result.refused) {
  result.errors.push(`refused: ${result.refused}`);
  if (fmt === 'json') {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('## ADR Reindex refused (nothing stored or removed)');
    console.log('');
    console.log(`- ${result.refused}.`);
  }
  process.exit(1);
}

function staleKeys() {
  const reads = NAMESPACES.map(readNamespace);
  const failed = reads.filter((r) => !r.ok);
  if (failed.length) return { ok: false, errors: failed.map((r) => `read ${r.namespace}: ${r.error}`) };
  const stale = {};
  for (const r of reads) {
    stale[r.namespace] = [...new Set(r.entries.map((e) => e.key))]
      .filter((k) => !expected[r.namespace].has(k)).sort();
  }
  return { ok: true, stale };
}

if (dryRun) {
  const s = staleKeys();
  if (s.ok) result.stale = s.stale;
  else result.errors.push(...s.errors);
  if (fmt === 'json') {
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  }
  console.log('## ADR Reindex (dry run — nothing stored or removed)');
  console.log('');
  console.log(`Would store ${result.total} ADR record(s) and ${result.edges} edge(s) from ${ROOT},`);
  if (s.ok) {
    console.log(`then remove ${s.stale['adr-patterns'].length} stale record(s) and ${s.stale['adr-edges'].length} stale edge(s).`);
  } else {
    console.log('but the current index could not be read completely:');
    for (const e of s.errors) console.log(`- ${e}`);
  }
  process.exit(0);
}

// Step 1: upsert everything on disk. The old index stays in place meanwhile.
for (const a of adrs) {
  const r = memoryStore('adr-patterns', adrRecordKey(a), adrRecordValue(a));
  if (r === 'ok') result.storedRecords++;
  else result.errors.push(`${a.id} ${a.file}: ${r}`);
}
for (const e of allEdges) {
  const r = memoryStore('adr-edges', edgeKey(e), edgeValue(e));
  if (r === 'ok') result.storedEdges++;
  else result.errors.push(`${edgeKey(e)}: ${r}`);
}

// Step 2: remove rows without a source, only once the new index is complete.
if (result.errors.length) {
  result.staleRemovalSkipped = 'a store failed; stale rows were kept';
} else {
  const s = staleKeys();
  if (!s.ok) {
    result.staleRemovalSkipped = 'the index could not be read completely; stale rows were kept';
    result.errors.push(...s.errors);
  } else {
    result.stale = s.stale;
    for (const ns of NAMESPACES) {
      for (const key of s.stale[ns]) {
        const r = memoryDelete(ns, key);
        if (r === 'ok') result.removed[ns]++;
        else result.errors.push(`delete ${ns} ${key}: ${r}`);
      }
    }
  }
}

// Step 3: post-condition from a fresh read, not the loops' own tallies.
{
  const reads = NAMESPACES.map(readNamespace);
  const check = {};
  for (const r of reads) {
    if (!r.ok) {
      check[r.namespace] = { expected: expected[r.namespace].size, actual: null, ok: false, error: r.error };
      continue;
    }
    const keys = new Set(r.entries.map((e) => e.key));
    const missing = [...expected[r.namespace]].filter((k) => !keys.has(k));
    const extra = [...keys].filter((k) => !expected[r.namespace].has(k));
    check[r.namespace] = {
      expected: expected[r.namespace].size,
      actual: keys.size,
      ok: missing.length === 0 && extra.length === 0,
      ...(missing.length ? { missing: missing.slice(0, 20) } : {}),
      ...(extra.length ? { extra: extra.slice(0, 20) } : {}),
    };
  }
  // Kept for JSON consumers of the earlier shape: expected/actual are the adr-patterns counts.
  const p = check['adr-patterns'];
  result.postCondition = { expected: p.expected, actual: p.actual, ok: NAMESPACES.every((ns) => check[ns].ok), namespaces: check };
  if (!result.postCondition.ok) {
    for (const ns of NAMESPACES) {
      const c = check[ns];
      if (c.ok) continue;
      result.errors.push(
        `post-condition failed for ${ns}: expected ${c.expected} key(s), found ${c.actual === null ? `unreadable (${c.error})` : c.actual}` +
        (c.missing ? `; missing ${c.missing.join(', ')}` : '') + (c.extra ? `; unexpected ${c.extra.join(', ')}` : '') +
        (result.staleRemovalSkipped ? '' : '. Likely cause: a concurrent memory.db writer (daemon/MCP server) (#2621). Re-run reindex.mjs.'),
      );
    }
  }
}

if (fmt === 'json') {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log('## ADR Reindex Summary');
  console.log('');
  console.log(`Scanned root: ${ROOT}`);
  console.log(`ADR files on disk: **${result.total}**`);
  console.log('');
  console.log('### Rebuild');
  console.log(`- Records stored to \`adr-patterns\`: ${result.storedRecords}/${result.total}`);
  console.log(`- Edges stored to \`adr-edges\`: ${result.storedEdges}/${result.edges}`);
  console.log('');
  console.log('### Stale rows (no ADR file or relationship line)');
  if (result.staleRemovalSkipped) {
    console.log(`- Not removed: ${result.staleRemovalSkipped}`);
  } else {
    for (const ns of NAMESPACES) console.log(`- ${ns}: removed ${result.removed[ns]}/${result.stale[ns].length}`);
  }
  console.log('');
  console.log('### Post-condition (index == ADR files on disk)');
  for (const ns of NAMESPACES) {
    const c = result.postCondition.namespaces[ns];
    console.log(`- ${ns}: expected ${c.expected}, actual ${c.actual === null ? 'unreadable' : c.actual}, ${c.ok ? 'OK' : 'FAILED'}`);
  }
  if (result.errors.length) {
    console.log('');
    console.log('### Errors');
    for (const e of result.errors.slice(0, 10)) console.log(`- ${e}`);
  }
}

process.exit(result.postCondition.ok && result.errors.length === 0 ? 0 : 1);
