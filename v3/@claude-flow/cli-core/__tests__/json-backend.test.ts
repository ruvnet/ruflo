import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
});

describe('JsonMemoryBackend composite keys', () => {
  let dir: string;
  let file: string;
  let backend: JsonMemoryBackend;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'json-backend-keys-'));
    file = join(dir, 'memory.json');
    backend = new JsonMemoryBackend({ path: file });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const legacyEntry = (namespace: string, key: string, value: string) => ({
    key,
    value,
    namespace,
    tags: [],
    storedAt: '2026-01-01T00:00:00.000Z',
    accessCount: 0,
    lastAccessed: '2026-01-01T00:00:00.000Z',
  });

  const legacyFile = (entries: Record<string, unknown>) => JSON.stringify({
    version: 1,
    backend: 'json',
    entries,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  it('keeps tuples distinct when namespace or key contains ::', async () => {
    await backend.store('b::c', 'v1', { namespace: 'a' });
    await backend.store('c', 'v2', { namespace: 'a::b' });

    const first = await backend.retrieve('b::c', { namespace: 'a' });
    const second = await backend.retrieve('c', { namespace: 'a::b' });
    expect(first).toMatchObject({ key: 'b::c', namespace: 'a', value: 'v1' });
    expect(second).toMatchObject({ key: 'c', namespace: 'a::b', value: 'v2' });

    expect((await backend.list({ namespace: 'a' })).map((e) => e.key)).toEqual(['b::c']);
    expect((await backend.list({ namespace: 'a::b' })).map((e) => e.key)).toEqual(['c']);
    expect((await backend.search('v1', { namespace: 'a' })).map((r) => r.key)).toEqual(['b::c']);
  });

  it('delete and upsert on one colliding tuple do not affect the other', async () => {
    await backend.store('b::c', 'v1', { namespace: 'a' });
    await backend.store('c', 'v2', { namespace: 'a::b' });

    await backend.store('c', 'v2-updated', { namespace: 'a::b', upsert: true });
    expect((await backend.retrieve('b::c', { namespace: 'a' }))?.value).toBe('v1');
    expect((await backend.retrieve('c', { namespace: 'a::b' }))?.value).toBe('v2-updated');

    expect(await backend.delete('b::c', { namespace: 'a' })).toBe(true);
    expect(await backend.retrieve('b::c', { namespace: 'a' })).toBeNull();
    expect((await backend.retrieve('c', { namespace: 'a::b' }))?.value).toBe('v2-updated');
  });

  it('loads legacy ${namespace}::${key} files and resolves their entries', async () => {
    writeFileSync(file, legacyFile({
      'a::b::c': legacyEntry('a', 'b::c', 'v1'),
      'team::notes': legacyEntry('team', 'notes', 'v2'),
    }));

    expect((await backend.retrieve('b::c', { namespace: 'a' }))?.value).toBe('v1');
    expect((await backend.retrieve('notes', { namespace: 'team' }))?.value).toBe('v2');
    const listed = await backend.list();
    expect(listed.map((e) => `${e.namespace}::${e.key}`).sort()).toEqual(['a::b::c', 'team::notes']);
  });

  it('rewrites legacy keys in the collision-free format on the next save', async () => {
    writeFileSync(file, legacyFile({
      'a::b': legacyEntry('a', 'b', 'v1'),
    }));

    expect((await backend.retrieve('b', { namespace: 'a' }))?.value).toBe('v1');

    const saved = JSON.parse(readFileSync(file, 'utf-8'));
    expect(Object.keys(saved.entries)).toEqual([JSON.stringify(['a', 'b'])]);
    expect(saved.entries['a::b']).toBeUndefined();
  });

  it('prefers the canonical entry over a legacy duplicate regardless of key order', async () => {
    const canonicalKey = JSON.stringify(['a', 'b']);
    for (const entries of [
      {
        [canonicalKey]: legacyEntry('a', 'b', 'canonical'),
        'a::b': legacyEntry('a', 'b', 'legacy'),
      },
      {
        'a::b': legacyEntry('a', 'b', 'legacy'),
        [canonicalKey]: legacyEntry('a', 'b', 'canonical'),
      },
    ]) {
      writeFileSync(file, legacyFile(entries));
      const fresh = new JsonMemoryBackend({ path: file });
      expect((await fresh.retrieve('b', { namespace: 'a' }))?.value).toBe('canonical');
    }
  });
});
