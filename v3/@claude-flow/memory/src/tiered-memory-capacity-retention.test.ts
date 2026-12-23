/**
 * Discriminating tests for TieredMemoryStore's capacity/retention
 * invariant (dream-cycle 2026-12-23, memory surface): a tier bounded at
 * `MAX_PER_TIER` should always end up holding its most-recent entries, both
 * during live operation and after a restart.
 *
 * Two independent bugs violated that invariant in opposite directions:
 *
 * 1. `store()`'s capacity-eviction guard fired on every call once a tier
 *    was at capacity, including calls that only overwrote an existing key
 *    and therefore never grew the tier — destroying one unrelated, live
 *    entry per such call, forever, for no reason.
 * 2. `hydrate()` admitted persisted rows in ascending-`ts` order and
 *    skipped everything once a tier map was full, so a tier that had
 *    accumulated more than `MAX_PER_TIER` persisted rows (disclosed but
 *    not fixed on 2026-11-23) rehydrated with its OLDEST rows on restart —
 *    the opposite bias from the live store() path, which evicts oldest.
 */

import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TieredMemoryStore } from './tiered-memory.js';

describe('TieredMemoryStore.store() — capacity eviction must not fire on a pure overwrite', () => {
  it('overwriting an existing key at capacity leaves the tier size unchanged', () => {
    const store = new TieredMemoryStore();
    for (let i = 0; i < 5000; i++) store.store(`k${i}`, `v${i}`, 'working');
    expect(store.getTierStats().working).toBe(5000);

    // k2500 already exists — this call must not grow OR shrink the tier.
    store.store('k2500', 'updated', 'working');

    expect(store.getTierStats().working).toBe(5000);
  });

  it('overwriting an existing key at capacity does not evict an unrelated entry', () => {
    const store = new TieredMemoryStore();
    for (let i = 0; i < 5000; i++) store.store(`k${i}`, `v${i}`, 'working');

    // k0 is the oldest by original insertion order and would be the
    // eviction target if the (buggy) guard fired on this overwrite.
    store.store('k2500', 'updated', 'working');

    expect(store.recall('k0', 1).map((e) => e.key)).toEqual(['k0']);
  });

  it('control: a genuinely new key at capacity still evicts the real oldest entry', () => {
    const store = new TieredMemoryStore();
    for (let i = 0; i < 5000; i++) store.store(`k${i}`, `v${i}`, 'working');

    store.store('k-new', 'brand new', 'working'); // not a pre-existing key

    expect(store.getTierStats().working).toBe(5000); // still capped
    expect(store.recall('k0', 1)).toHaveLength(0); // real oldest entry evicted
    expect(store.recall('k-new', 1)).toHaveLength(1); // new entry admitted
  });
});

describe('TieredMemoryStore.hydrate() — restart must keep the newest MAX_PER_TIER rows', () => {
  const dbs: Database.Database[] = [];
  const dirs: string[] = [];

  function freshDbPath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiered-hydrate-retention-'));
    dirs.push(dir);
    return path.join(dir, 'agentdb-memory.db');
  }

  function open(dbPath: string): Database.Database {
    const db = new Database(dbPath);
    dbs.push(db);
    return db;
  }

  afterEach(() => {
    for (const db of dbs.splice(0)) { try { db.close(); } catch { /* already closed */ } }
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('drops the oldest rows and keeps the newest when a tier has more than MAX_PER_TIER persisted rows', () => {
    const dbPath = freshDbPath();
    const db = open(dbPath);
    new TieredMemoryStore({ db }); // creates the table

    // Write directly to SQLite (bypassing the live store() eviction path)
    // to simulate a tier that accumulated more than MAX_PER_TIER rows —
    // e.g. a long-running deployment, or rows written before this fix.
    const insert = db.prepare(
      `INSERT INTO tiered_memory (id, key, value, tier, ts, archived) VALUES (?, ?, ?, 'semantic', ?, 0)`,
    );
    const TOTAL = 5005;
    // Fixed-width, zero-padded keys: no key is a substring/prefix of another,
    // so recall()'s substring matching can't false-positive across rows.
    const keyFor = (i: number) => `key_${String(i).padStart(5, '0')}`;
    // One transaction, not 5005 auto-committed inserts — the latter is slow
    // enough on some CI runners to blow past vitest's default test timeout.
    db.transaction(() => {
      for (let i = 0; i < TOTAL; i++) insert.run(`row_${i}`, keyFor(i), `val_${i}`, i);
    })();

    const rehydrated = new TieredMemoryStore({ db: open(dbPath) });

    expect(rehydrated.getTierStats().semantic).toBe(5000);
    expect(rehydrated.recall(keyFor(0), 1)).toHaveLength(0); // oldest — must be dropped
    expect(rehydrated.recall(keyFor(4), 1)).toHaveLength(0); // 5th-oldest — still over the line
    expect(rehydrated.recall(keyFor(5004), 1)).toHaveLength(1); // newest — must survive
    expect(rehydrated.recall(keyFor(5), 1)).toHaveLength(1); // first one inside the kept window
  });

  it('a duplicate-key row (e.g. a stale row left by a failed unpersist) does not evict an unrelated entry', () => {
    const dbPath = freshDbPath();
    const db = open(dbPath);
    new TieredMemoryStore({ db }); // creates the table

    const keyFor = (i: number) => `key_${String(i).padStart(5, '0')}`;
    const insert = db.prepare(
      `INSERT INTO tiered_memory (id, key, value, tier, ts, archived) VALUES (?, ?, ?, 'working', ?, 0)`,
    );
    db.transaction(() => {
      for (let i = 0; i < 5000; i++) insert.run(`row_${i}`, keyFor(i), `val_${i}`, i);
      // A second, newer row for an ALREADY-PRESENT key (same key, different
      // id) — the tier does not grow, so this must not evict anything.
      insert.run('row_dup', keyFor(2500), 'val_2500_updated', 10000);
    })();

    const rehydrated = new TieredMemoryStore({ db: open(dbPath) });

    expect(rehydrated.getTierStats().working).toBe(5000);
    expect(rehydrated.recall(keyFor(0), 1)).toHaveLength(1); // true oldest must survive
  });
});
