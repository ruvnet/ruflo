/**
 * #5157: `memory.backend` was accepted by `config set`, persisted, and never
 * read, while `memory.persistPath` beside it was honoured. The memory store
 * has no backend selector (it always runs the sql.js store with the AgentDB
 * bridge layered on top), so the fix is to stop the value being silently
 * ignored: `config set` warns, and `memory stats` reports the configured
 * value beside the effective one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  list: vi.fn(), labels: vi.fn(), json: vi.fn(), warning: vi.fn(), error: vi.fn(),
}));
vi.mock('../src/memory/memory-initializer.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/memory/memory-initializer.js')>(),
  listEntries: mocks.list,
  initializeMemoryDatabase: vi.fn(async () => ({ success: true })),
  checkMemoryInitialization: mocks.labels,
  getHNSWStatus: () => ({ algorithm: 'brute-force', available: false }),
  loadEmbeddingModel: async () => ({ success: false, dimensions: 0 }),
}));
vi.mock('../src/memory/sibling-store.js', () => ({ countSiblingStoreRows: async () => null }));
vi.mock('../src/output.js', () => ({ output: {
  printJson: mocks.json, printWarning: mocks.warning, printError: mocks.error,
  writeln: vi.fn(), printTable: vi.fn(), printInfo: vi.fn(), bold: (s: string) => s,
  warning: (s: string) => s, dim: (s: string) => s, success: (s: string) => s,
} }));
vi.mock('../src/prompt.js', () => ({ select: vi.fn(), input: vi.fn(), confirm: vi.fn() }));
vi.mock('../src/mcp-client.js', () => ({ MCPClientError: class extends Error {}, callMCPTool: async (name: string, args: object) => {
  const { memoryTools } = await import('../src/mcp-tools/memory-tools.js');
  return memoryTools.find(tool => tool.name === name)!.handler(args);
} }));

const { memoryCommand } = await import('../src/commands/memory.js');
const { configCommand } = await import('../src/commands/config.js');
const { configManager } = await import('../src/services/config-file-manager.js');
const { resolveConfiguredMemoryBackend, resolveMemoryRoot } = await import('../src/memory/memory-root.js');
const stats = memoryCommand.subcommands!.find(command => command.name === 'stats')!;
const set = configCommand.subcommands!.find(command => command.name === 'set')!;

let dir: string;
let store: string;
const writeConfig = (memory: Record<string, unknown>) =>
  writeFileSync(join(dir, 'claude-flow.config.json'), JSON.stringify({ memory }));
const runStats = (format = 'json') =>
  stats.action!({ cwd: dir, args: [], flags: { _: [], format, path: store }, interactive: false }) as Promise<any>;
const runSet = (key: string, value: string) =>
  set.action!({ cwd: dir, args: [], flags: { _: [], key, value }, interactive: false }) as Promise<any>;

beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'memory-backend-5157-'));
  store = join(dir, 'memory.db');
  writeFileSync(store, Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.from('store')]));
  for (const name of ['CLAUDE_FLOW_MEMORY_BACKEND', 'CLAUDE_FLOW_MEMORY_TYPE', 'CLAUDE_FLOW_DB_PATH', 'CLAUDE_FLOW_MEMORY_PATH', 'CLAUDE_FLOW_CONFIG']) {
    vi.stubEnv(name, '');
  }
  configManager.load(dir);
  mocks.labels.mockResolvedValue({ initialized: true, version: '3' });
  mocks.list.mockResolvedValue({ success: true, total: 0, entries: [] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('#5157 memory.backend is reported as not applied', () => {
  it('reads memory.backend from the same file that supplies memory.persistPath', () => {
    writeConfig({ backend: 'agentdb', persistPath: 'custom-store' });
    expect(resolveMemoryRoot(dir)).toBe(join(dir, 'custom-store'));
    expect(resolveConfiguredMemoryBackend(dir)).toEqual({
      value: 'agentdb', source: 'claude-flow.config.json#memory.backend',
    });
  });

  it('memory stats shows the configured backend beside the effective one', async () => {
    writeConfig({ backend: 'agentdb' });
    const result = await runStats();
    expect(result.success).toBe(true);
    expect(result.data.backend).toBe('sqlite (bridge, brute-force cosine)');
    expect(result.data.configuredBackend).toEqual({
      value: 'agentdb',
      source: 'claude-flow.config.json#memory.backend',
      applied: false,
    });
  });

  it('memory stats warns in text mode when the configured backend differs', async () => {
    writeConfig({ backend: 'agentdb' });
    expect((await runStats('text')).success).toBe(true);
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('memory.backend = agentdb is stored but not read'));
  });

  it('issue reproduction: config set memory.backend, then memory stats reports it as not applied', async () => {
    expect((await runSet('memory.backend', 'agentdb')).success).toBe(true);
    const result = await runStats();
    expect(result.data.configuredBackend).toEqual({
      value: 'agentdb', source: 'claude-flow.config.json#memory.backend', applied: false,
    });
  });

  it('the env var wins over the config file, as it does for the memory path', async () => {
    writeConfig({ backend: 'agentdb' });
    vi.stubEnv('CLAUDE_FLOW_MEMORY_BACKEND', 'sqlite');
    const result = await runStats();
    expect(result.data.configuredBackend).toMatchObject({ value: 'sqlite', source: 'CLAUDE_FLOW_MEMORY_BACKEND' });
  });

  it('reads the legacy memory.type name and .claude-flow/config.json', () => {
    mkdirSync(join(dir, '.claude-flow'));
    writeFileSync(join(dir, '.claude-flow', 'config.json'), JSON.stringify({ memory: { type: 'sqlite' } }));
    expect(resolveConfiguredMemoryBackend(dir)).toEqual({
      value: 'sqlite', source: join('.claude-flow', 'config.json') + '#memory.type',
    });
  });

  it('control: the hybrid default init writes, or no setting, prints no warning', async () => {
    expect((await runStats('text')).success).toBe(true);
    expect((await runStats()).data.configuredBackend).toBeUndefined();
    writeConfig({ backend: 'hybrid' });
    expect((await runStats('text')).success).toBe(true);
    expect(mocks.warning).not.toHaveBeenCalled();
  });

  it('config set warns that a non-default memory.backend has no effect, but still persists it', async () => {
    const result = await runSet('memory.backend', 'agentdb');
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ key: 'memory.backend', value: 'agentdb', applied: false });
    expect(mocks.warning).toHaveBeenCalledWith(expect.stringContaining('not read'));
    expect(configManager.get(dir, 'memory.backend')).toBe('agentdb');
  });

  it('config set stays quiet for hybrid and for unrelated keys', async () => {
    expect((await runSet('memory.backend', 'hybrid')).success).toBe(true);
    expect((await runSet('memory.persistPath', 'custom-store')).success).toBe(true);
    expect(mocks.warning).not.toHaveBeenCalled();
  });
});
