---
name: adr-reindex
description: Reconcile the ADR index against a DELETED ADR file or relation line — store every current record, then remove only the rows with no source (scripts/reindex.mjs). Use when adr-index alone leaves stale rows behind.
argument-hint: ""
allowed-tools: Bash mcp__plugin_ruflo-core_ruflo__memory_list
---

# ADR Reindex

`adr-index` only ever **adds** or upserts rows — it has no way to remove one. Delete an ADR file (or a single relation line from a surviving file) and the row `adr-index` wrote for it survives every future `adr-index` run, forever, with no dangling-ref or cycle ever pointing at it. `adr-verify` then certifies the resulting graph as healthy, because an orphan row with zero edges in or out is invisible to both its checks. See issue #2666.

This is a different failure mode from staleness (an ADR that changed but whose stored record didn't) — that's convergence, `adr-index`'s job. This is **reaping** — the source of truth (the ADR file) is gone, so the derived cache row for it must be gone too.

## When to use

- After deleting an ADR file (or removing a relation line from one)
- Periodically, as a scheduled reconcile (`adr-verify` can't catch what `adr-reindex` catches — see below)
- If `adr-verify`'s ADR count looks higher than `find docs/adr -name '*.md' | wc -l`

## Steps

```bash
node plugins/ruflo-adr/scripts/reindex.mjs
```

Optional env:
- `REINDEX_FORMAT=json` — JSON instead of markdown
- `REINDEX_DRY_RUN=1` — list the stale rows it would remove; store and remove nothing
- `ADR_ROOT=/path` — scan root **and** the root the underlying `memory store`/`list`/`delete` subprocesses run from (must match whatever root `adr-index` was last run with, or you'll reconcile the wrong repo's namespace)
- Run it from the project root (the folder with `.git` or `.swarm`). From a subfolder, or with no ADR file found, it refuses, changes nothing and exits 1, because every ADR outside the scan would look deleted (#5705). `REINDEX_ALLOW_EMPTY=1` empties the index on purpose when every ADR was removed.
- `ADR_REINDEX_TIMEOUT_MS` — per-`memory list` timeout (default 60000, max 120000)

## What it does

1. **Store** — re-scans every ADR currently on disk (same dual-format parser `adr-index` uses) and upserts each record and relationship edge. The old index stays in place meanwhile, so stopping here leaves old plus new rows, never an empty index (#5666).
2. **Remove stale rows** — lists both namespaces in full and runs `memory delete` for each key that no longer has an ADR file or relation line. Skipped entirely if any store failed or either namespace could not be read completely; removing rows is only safe once the new index is known to be complete.
3. **Post-condition** — re-lists both namespaces and asserts each holds exactly the expected keys. This is stronger than `adr-index`'s "N stored, 0 errors" tally: a concurrent memory.db writer could resurrect or drop rows while every store call still reports success — only a fresh read catches that.

Exits non-zero if a store or delete failed, a namespace was unreadable, or the post-condition fails.

## Why not purge and rebuild

Earlier versions hard-deleted both namespaces with `memory purge` and then stored everything again. An interrupted or failing run (killed process, a store error, a busy database) left the index empty until the next successful run (#5666). Storing first and deleting only the difference has no such window.

`memory delete` hides the row from `memory list` and `memory search`, and a later `memory store` of the same key revives it (upsert is the default, #2594), so a restored ADR file comes back on the next reindex.

## Caveats

- **#2621 (unaddressed):** a daemon or MCP server mid a read-modify-write cycle on the sql.js fallback path can still flush an older image afterward and resurrect or drop rows. The post-condition check exists specifically to surface this; re-run the skill if it fails.
- Cross-repo `related`/`depends-on` edges pointing at an ADR that was never scanned in *this* root (a legitimate sibling-repo reference, not an orphan) are removed the same as any edge with no relation line in this root — they only survive if the sibling repo's ADRs are indexed in the same run. This matches `adr-verify`'s own documented "dangling ref, common cause: sibling repo" caveat.
- A namespace larger than 10,000 rows cannot be listed completely, so stale rows are kept and the run exits 1.

## Cross-references

- `adr-index` — convergence (add/upsert); this skill is reaping (remove what's gone)
- `adr-verify` — read-back integrity check; run after reindex to confirm `adrCount` matches disk
- `scripts/reindex.mjs` — implementation
- ADR-0002 (`docs/adrs/`) — the decision record for this skill, amended for #5666
