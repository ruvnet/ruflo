import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMemoryCommand } from '../src/commands/memory.js';
import { JsonMemoryBackend } from '../src/memory/json-backend.js';

describe('memory store flags', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'memory-store-'));
    path = join(dir, 'memory.json');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['--upsert', 'demo-key', 'demo-value'],
    ['demo-key', 'demo-value', '--upsert'],
    ['--upsert=true', 'demo-key', 'demo-value'],
  ])('overwrites the same entry with %s %s %s', async (...args) => {
    await new JsonMemoryBackend({ path }).store('demo-key', 'old', { namespace: 'test' });
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});

    const code = await runMemoryCommand([
      'store', ...args, '--path', path, '--namespace', 'test',
      '--tags', 'a,b', '--ttl=3600', '--format', 'json',
    ]);

    expect(code).toBe(0);
    expect(JSON.parse(output.mock.calls[0][0])).toEqual({ ok: true, key: 'demo-key', namespace: 'test' });
    const entry = await new JsonMemoryBackend({ path }).retrieve('demo-key', { namespace: 'test' });
    expect(entry).toMatchObject({ value: 'demo-value', tags: ['a', 'b'], ttlSeconds: 3600 });
  });
});
