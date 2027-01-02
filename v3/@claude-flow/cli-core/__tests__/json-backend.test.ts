import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonMemoryBackend } from '../src/memory/json-backend.js';

describe('JsonMemoryBackend TTL behavior', () => {
  let dir: string;
  let backend: JsonMemoryBackend;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'json-backend-ttl-'));
    backend = new JsonMemoryBackend({ path: join(dir, 'memory.json') });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('immediately treats an entry stored with ttl: 0 as expired on read while entry with no ttl is not', async () => {
    await backend.store('expires-immediately', 'val1', { ttl: 0 });
    await backend.store('lives-forever', 'val2');

    expect(await backend.retrieve('expires-immediately')).toBeNull();
    const retained = await backend.retrieve('lives-forever');
    expect(retained).not.toBeNull();
    expect(retained?.value).toBe('val2');

    const listed = await backend.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].key).toBe('lives-forever');
  });

  it('excludes expired entries from stats counts and namespaces', async () => {
    await backend.store('expired', 'val1', { ttl: 0, namespace: 'gone' });
    await backend.store('live', 'val2', { namespace: 'kept' });

    const stats = await backend.stats();
    expect(stats.totalEntries).toBe(1);
    expect(stats.namespaces).toEqual(['kept']);
    expect(stats.sizeBytes).toBeGreaterThan(0);
  });

  it('reports zero entries and no namespaces when every entry is expired', async () => {
    await backend.store('expired', 'val1', { ttl: 0, namespace: 'gone' });

    const stats = await backend.stats();
    expect(stats.totalEntries).toBe(0);
    expect(stats.namespaces).toEqual([]);
    expect(stats.sizeBytes).toBeGreaterThan(0);
  });
});

describe('JsonMemoryBackend composite keys', () => {
  let dir: string;
  let backend: JsonMemoryBackend;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'json-backend-keys-'));
    backend = new JsonMemoryBackend({ path: join(dir, 'memory.json') });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps tuples that collide under a :: delimiter in separate entries', async () => {
    await backend.store('b::c', 'first', { namespace: 'a' });
    await backend.store('c', 'second', { namespace: 'a::b' });

    expect((await backend.retrieve('b::c', { namespace: 'a' }))?.value).toBe('first');
    expect((await backend.retrieve('c', { namespace: 'a::b' }))?.value).toBe('second');

    const listedA = await backend.list({ namespace: 'a' });
    expect(listedA.map((e) => e.key)).toEqual(['b::c']);
    const listedAB = await backend.list({ namespace: 'a::b' });
    expect(listedAB.map((e) => e.key)).toEqual(['c']);
    expect((await backend.stats()).namespaces).toEqual(['a', 'a::b']);

    expect(await backend.delete('b::c', { namespace: 'a' })).toBe(true);
    expect(await backend.retrieve('b::c', { namespace: 'a' })).toBeNull();
    expect((await backend.retrieve('c', { namespace: 'a::b' }))?.value).toBe('second');
  });

  it('still loads a file written with legacy :: composite keys', async () => {
    const path = join(dir, 'memory.json');
    const entry = {
      key: 'b::c',
      value: 'legacy',
      namespace: 'a',
      tags: [],
      storedAt: new Date().toISOString(),
      accessCount: 0,
      lastAccessed: new Date().toISOString(),
    };
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        backend: 'json',
        entries: { 'a::b::c': entry },
        createdAt: entry.storedAt,
        updatedAt: entry.storedAt,
      }),
      'utf-8',
    );
    const legacy = new JsonMemoryBackend({ path });

    expect((await legacy.retrieve('b::c', { namespace: 'a' }))?.value).toBe('legacy');
    // The colliding tuple is a different entry and can be stored alongside.
    await legacy.store('c', 'second', { namespace: 'a::b' });
    expect((await legacy.retrieve('b::c', { namespace: 'a' }))?.value).toBe('legacy');
    expect((await legacy.retrieve('c', { namespace: 'a::b' }))?.value).toBe('second');
  });
});
