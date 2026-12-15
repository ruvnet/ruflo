/**
 * memory_export → memory_import used to drop each row's TTL, provenance and
 * creation time: an entry stored with a one-hour TTL came back permanent, a
 * `user_claim` came back `unknown` (defeating ADR-323 trust filters), and every
 * row looked newly created.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dir: string;
let cwd: string;

beforeEach(() => {
  cwd = process.cwd();
  dir = mkdtempSync(join(tmpdir(), 'memory-roundtrip-'));
  process.chdir(dir);
  vi.stubEnv('CLAUDE_FLOW_DISABLE_BRIDGE', '1');
  vi.stubEnv('CLAUDE_FLOW_ENCRYPT_AT_REST', '0');
  vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', join(dir, '.swarm'));
  vi.resetModules();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  process.chdir(cwd);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function load() {
  const mem = await import('../src/memory/memory-initializer.js');
  const { memoryTools } = await import('../src/mcp-tools/memory-tools.js');
  const { localCliContext } = await import('../src/mcp-tools/path-containment.js');
  const tool = (name: string) => memoryTools.find(t => t.name === name)!;
  return { mem, tool, ctx: localCliContext() };
}

const rowsOf = async (mem: any, dbPath: string) =>
  Object.fromEntries((await mem.listEntries({ dbPath, limit: 100 })).entries.map((e: any) => [e.key, e]));

describe('memory export → import keeps TTL, provenance and creation time', () => {
  it('restores the remaining TTL, the provenance type and createdAt', async () => {
    const { mem, tool, ctx } = await load();
    const source = join(dir, 'source.db');
    const target = join(dir, 'target.db');
    await mem.initializeMemoryDatabase({ dbPath: source });
    const stored = await mem.storeEntry({
      dbPath: source, key: 'claim', value: 'the user said the deploy window is Friday',
      ttl: 3600, provenanceType: 'user_claim', generateEmbeddingFlag: false,
    });
    expect(stored.success).toBe(true);
    const before = (await rowsOf(mem, source)).claim;
    // Make "kept the original" distinguishable from "stamped at import time".
    await new Promise(r => setTimeout(r, 25));

    const out = join(dir, 'export.json');
    const exported = await tool('memory_export').handler({ outputPath: out, dbPath: source }, ctx) as any;
    expect(exported.error).toBeUndefined();
    const imported = await tool('memory_import').handler({ inputPath: out, dbPath: target }, ctx) as any;
    expect(imported).toMatchObject({ success: true });

    const after = (await rowsOf(mem, target)).claim;
    expect(after).toBeDefined();
    expect(after.provenanceType).toBe('user_claim');
    expect(Number(after.createdAt)).toBe(Number(before.createdAt));
    expect(after.expiresAt).not.toBeNull();
    expect(Math.abs(Number(after.expiresAt) - Number(before.expiresAt))).toBeLessThan(2000);
  });

  it('does not import a row whose TTL has already passed', async () => {
    const { mem, tool, ctx } = await load();
    const target = join(dir, 'target.db');
    const file = join(dir, 'export.json');
    writeFileSync(file, JSON.stringify({
      schema: 'ruflo-memory-export/v1.1',
      entries: [
        { key: 'live', namespace: 'default', value: 'still valid', expiresAt: Date.now() + 3_600_000 },
        { key: 'gone', namespace: 'default', value: 'expired an hour ago', expiresAt: Date.now() - 3_600_000 },
      ],
    }));
    const imported = await tool('memory_import').handler({ inputPath: file, dbPath: target }, ctx) as any;
    expect(imported).toMatchObject({ success: true, expired: 1 });
    expect(Object.keys(await rowsOf(mem, target))).toEqual(['live']);
  });

  it('writes the new fields into the export file', async () => {
    const { mem, tool, ctx } = await load();
    const source = join(dir, 'source.db');
    await mem.initializeMemoryDatabase({ dbPath: source });
    await mem.storeEntry({ dbPath: source, key: 'k', value: 'v', ttl: 60, provenanceType: 'tool_result', generateEmbeddingFlag: false });
    const out = join(dir, 'export.json');
    await tool('memory_export').handler({ outputPath: out, dbPath: source }, ctx);
    const entry = JSON.parse(readFileSync(out, 'utf-8')).entries[0];
    expect(entry.provenanceType).toBe('tool_result');
    expect(typeof entry.expiresAt).toBe('number');
  });
});
