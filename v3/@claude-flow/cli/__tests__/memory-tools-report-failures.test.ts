/**
 * The memory store reports a failed read or write as `{ success: false, error }`
 * instead of throwing (an open native WAL connection is the common cause). The
 * MCP tools used to ignore that field, so an agent was told a migration had
 * completed, a key did not exist, or nothing needed cleaning, when the store
 * had simply refused to answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  store: vi.fn(), get: vi.fn(), del: vi.fn(), list: vi.fn(),
  call: vi.fn(), success: vi.fn(), error: vi.fn(),
}));
vi.mock('../src/memory/memory-initializer.js', () => ({
  storeEntry: mocks.store,
  getEntry: mocks.get,
  deleteEntry: mocks.del,
  listEntries: mocks.list,
  searchEntries: vi.fn(),
  initializeMemoryDatabase: vi.fn(),
  checkMemoryInitialization: vi.fn(async () => ({ initialized: true })),
  resolveDbPath: (p?: string) => p ?? '.swarm/memory.db',
  getHNSWStatus: () => ({ algorithm: 'brute-force' }),
  reconcileHNSWIndex: vi.fn(async () => 0),
}));
vi.mock('../src/mcp-client.js', () => ({ callMCPTool: mocks.call, MCPClientError: class extends Error {} }));
vi.mock('../src/output.js', () => ({
  output: new Proxy({}, {
    get: (_t, prop) => (prop === 'printSuccess' ? mocks.success : prop === 'printError' ? mocks.error : (v: unknown) => v),
  }),
}));
vi.mock('../src/commands/memory-distill.js', () => ({ distillCommand: {} }));
vi.mock('../src/commands/memory-backup.js', () => ({ backupCommand: {} }));

const WAL = 'memory database has an active native WAL connection; close it first';
const MARKER = '.claude-flow/memory/.migrated-to-sqlite';
let cwd: string;
let dir: string;

/** A fresh module each time: the tools keep per-process migration state. */
async function tool(name: string) {
  vi.resetModules();
  const { memoryTools } = await import('../src/mcp-tools/memory-tools.js');
  return memoryTools.find(t => t.name === name)!;
}

function writeLegacyStore(): void {
  mkdirSync(join(dir, '.claude-flow/memory'), { recursive: true });
  writeFileSync(join(dir, '.claude-flow/memory/store.json'), JSON.stringify({
    version: '1',
    entries: { a: { key: 'a', value: 'one' }, b: { key: 'b', value: 'two' } },
  }));
}

beforeEach(() => {
  cwd = process.cwd();
  dir = mkdtempSync(join(tmpdir(), 'memory-tools-failures-'));
  process.chdir(dir);
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.store.mockResolvedValue({ success: true, id: 'x' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('memory_migrate counts what the store accepted', () => {
  it('does not report or mark completion when a write is rejected', async () => {
    writeLegacyStore();
    mocks.store.mockImplementation(async (e: { key: string }) =>
      e.key === 'b' ? { success: false, id: '', error: WAL } : { success: true, id: 'x' });
    const result = await (await tool('memory_migrate')).handler({}) as any;
    expect(result).toMatchObject({ success: false, migrated: 1, failed: 1, total: 2 });
    expect(result.message).toMatch(/1 of 2/);
    expect(JSON.stringify(result.errors)).toContain('WAL');
    expect(existsSync(join(dir, MARKER))).toBe(false);
  });

  it('retries on the next run, and counts a key already in the store as kept', async () => {
    writeLegacyStore();
    mocks.store.mockImplementation(async (e: { key: string }) => e.key === 'a'
      ? { success: false, id: '', error: 'key "a" already exists in namespace "default" — pass upsert=true' }
      : { success: true, id: 'x' });
    const result = await (await tool('memory_migrate')).handler({}) as any;
    expect(result).toMatchObject({ success: true, migrated: 1, kept: 1, failed: 0, total: 2 });
    expect(existsSync(join(dir, MARKER))).toBe(true);
  });

  it('does not repeat a failed automatic migration on every tool call', async () => {
    writeLegacyStore();
    mocks.store.mockResolvedValue({ success: false, id: '', error: WAL });
    mocks.get.mockResolvedValue({ success: true, found: false });
    const retrieve = await tool('memory_retrieve');
    await retrieve.handler({ key: 'k' });
    expect(mocks.store).toHaveBeenCalledTimes(2);
    await retrieve.handler({ key: 'k' });
    expect(mocks.store).toHaveBeenCalledTimes(2);
    expect(existsSync(join(dir, MARKER))).toBe(false);
  });
});

describe('read and delete failures are reported, not shown as "absent"', () => {
  it('memory_retrieve returns the store error instead of found:false alone', async () => {
    mocks.get.mockResolvedValue({ success: false, found: false, error: WAL });
    const result = await (await tool('memory_retrieve')).handler({ key: 'old1' }) as any;
    expect(result.found).toBe(false);
    expect(result.error).toContain('WAL');
  });

  it('memory_delete returns the store error', async () => {
    mocks.del.mockResolvedValue({ success: false, deleted: false, error: WAL });
    const result = await (await tool('memory_delete')).handler({ key: 'old1' }) as any;
    expect(result).toMatchObject({ success: false, deleted: false });
    expect(result.error).toContain('WAL');
  });

  it('memory_cleanup fails when it cannot list the store', async () => {
    mocks.list.mockResolvedValue({ success: false, entries: [], total: 0, error: WAL });
    const result = await (await tool('memory_cleanup')).handler({}) as any;
    expect(result.success).toBe(false);
    expect(result.error).toContain('WAL');
  });

  it('memory_cleanup counts only the rows it actually deleted', async () => {
    const past = Date.now() - 60_000;
    mocks.list.mockResolvedValue({
      success: true, total: 2,
      entries: [
        { key: 'x', namespace: 'default', size: 10, expiresAt: past },
        { key: 'y', namespace: 'default', size: 10, expiresAt: past },
      ],
    });
    mocks.del.mockImplementation(async (e: { key: string }) => e.key === 'x'
      ? { success: true, deleted: true }
      : { success: false, deleted: false, error: WAL });
    const result = await (await tool('memory_cleanup')).handler({ dryRun: false }) as any;
    expect(result.success).toBe(false);
    expect(result.deleted).toMatchObject({ entries: 1, failed: 1 });
    expect(result.freed.bytes).toBe(10);
    expect(result.error).toContain('WAL');
  });
});

describe('ruflo memory cleanup', () => {
  async function cleanup(flags: Record<string, unknown>) {
    vi.resetModules();
    const { memoryCommand } = await import('../src/commands/memory.js');
    const cmd = memoryCommand.subcommands!.find(c => c.name === 'cleanup')!;
    return cmd.action!({ args: [], flags } as any);
  }

  it('exits 1 with the tool error instead of printing a zero-row analysis', async () => {
    mocks.call.mockResolvedValue({ success: false, dryRun: true, error: `Could not list memory entries: ${WAL}` });
    const result = await cleanup({ dryRun: true });
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('WAL'));
    expect(mocks.error).not.toHaveBeenCalledWith(expect.stringContaining('TypeError'));
  });

  it('exits 1 when some deletions failed', async () => {
    mocks.call.mockResolvedValue({
      success: false, dryRun: false, error: `1 entry could not be deleted: default/y: ${WAL}`,
      candidates: { expired: 2, stale: 0, lowQuality: 0, total: 2 },
      deleted: { entries: 1, vectors: 0, patterns: 0, failed: 1 },
      freed: { bytes: 10, formatted: '10 B' }, duration: 1,
    });
    const result = await cleanup({ force: true });
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('could not be deleted'));
  });
});
