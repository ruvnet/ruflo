/**
 * Regression coverage for #5660: MCP memory calls that omit `dbPath` must
 * honor `CLAUDE_FLOW_DB_PATH` on both the native bridge path and the sql.js
 * fallback path, matching the CLI's `resolveDbPath()` precedence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __setMemoryBridgeRegistryFactoryForTests,
  _resetRegistryCacheForTest,
  isBridgeAvailable,
} from '../src/memory/memory-bridge.js';
import {
  _resetMemoryRootCache,
  checkMemoryInitialization,
  deleteEntry,
  getEntry,
  initializeMemoryDatabase,
  listEntries,
  resolveDbPath,
  storeEntry,
} from '../src/memory/memory-initializer.js';

const ENV_KEYS = [
  'CLAUDE_FLOW_DB_PATH',
  'CLAUDE_FLOW_MEMORY_PATH',
  'CLAUDE_FLOW_DISABLE_BRIDGE',
  'CLAUDE_FLOW_ENABLE_NATIVE_BRIDGE_ON_WINDOWS',
] as const;

let testDir: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  testDir = realpathSync(mkdtempSync(join(tmpdir(), 'memory-bridge-db-path-5660-')));
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  _resetMemoryRootCache();
  _resetRegistryCacheForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetRegistryCacheForTest();
  _resetMemoryRootCache();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(testDir, { recursive: true, force: true });
});

function captureRegistry(initializedPaths: string[]) {
  return () => ({
    initialize: async (opts: { dbPath: string }) => {
      initializedPaths.push(opts.dbPath);
    },
    shutdown: async () => {},
    getAgentDB: () => ({}),
    getAgentDBInitError: () => null,
    get: () => undefined,
    set: () => {},
    listControllers: () => [],
  });
}

describe('CLAUDE_FLOW_DB_PATH when dbPath is omitted (#5660)', () => {
  it('opens trimmed CLAUDE_FLOW_DB_PATH in the bridge instead of the default agentdb-memory.db sibling', async () => {
    const defaultRoot = join(testDir, 'default-root');
    const storeDir = join(testDir, 'store');
    mkdirSync(defaultRoot, { recursive: true });
    mkdirSync(storeDir, { recursive: true });
    const configuredDb = join(storeDir, 'notes.db');

    process.env.CLAUDE_FLOW_MEMORY_PATH = defaultRoot;
    process.env.CLAUDE_FLOW_DB_PATH = `  ${configuredDb}  `;
    process.env.CLAUDE_FLOW_ENABLE_NATIVE_BRIDGE_ON_WINDOWS = '1';

    const initializedPaths: string[] = [];
    __setMemoryBridgeRegistryFactoryForTests(captureRegistry(initializedPaths));

    expect(resolveDbPath()).toBe(configuredDb);
    expect(await isBridgeAvailable()).toBe(true);
    expect(initializedPaths).toEqual([configuredDb]);
    expect(existsSync(join(defaultRoot, 'agentdb-memory.db'))).toBe(false);
  });

  it('keeps an explicit dbPath above CLAUDE_FLOW_DB_PATH in the bridge', async () => {
    const storeDir = join(testDir, 'store');
    mkdirSync(storeDir, { recursive: true });
    const envDb = join(storeDir, 'env.db');
    const explicitDb = join(storeDir, 'explicit.db');

    process.env.CLAUDE_FLOW_DB_PATH = envDb;
    process.env.CLAUDE_FLOW_ENABLE_NATIVE_BRIDGE_ON_WINDOWS = '1';

    const initializedPaths: string[] = [];
    __setMemoryBridgeRegistryFactoryForTests(captureRegistry(initializedPaths));

    expect(await isBridgeAvailable(explicitDb)).toBe(true);
    expect(initializedPaths).toEqual([explicitDb]);
  });

  it('preserves the agentdb-memory.db sibling default when CLAUDE_FLOW_DB_PATH is unset or blank', async () => {
    const defaultRoot = join(testDir, '.swarm');
    mkdirSync(defaultRoot, { recursive: true });

    vi.spyOn(process, 'cwd').mockReturnValue(testDir);
    process.env.CLAUDE_FLOW_DB_PATH = '   ';
    process.env.CLAUDE_FLOW_ENABLE_NATIVE_BRIDGE_ON_WINDOWS = '1';

    const initializedPaths: string[] = [];
    __setMemoryBridgeRegistryFactoryForTests(captureRegistry(initializedPaths));

    expect(await isBridgeAvailable()).toBe(true);
    expect(initializedPaths).toEqual([join(defaultRoot, 'agentdb-memory.db')]);
  });

  it('preserves :memory: identically in resolveDbPath and the bridge', async () => {
    process.env.CLAUDE_FLOW_DB_PATH = ' :memory: ';
    process.env.CLAUDE_FLOW_ENABLE_NATIVE_BRIDGE_ON_WINDOWS = '1';

    const initializedPaths: string[] = [];
    __setMemoryBridgeRegistryFactoryForTests(captureRegistry(initializedPaths));

    expect(resolveDbPath()).toBe(':memory:');
    expect(await isBridgeAvailable()).toBe(true);
    expect(initializedPaths).toEqual([':memory:']);
  });

  it('does not warm up or create CLAUDE_FLOW_DB_PATH when init targets an explicit dbPath', async () => {
    const storeDir = join(testDir, 'store');
    mkdirSync(storeDir, { recursive: true });
    const envDb = join(storeDir, 'env.db');
    const explicitDb = join(storeDir, 'explicit.db');

    process.env.CLAUDE_FLOW_DB_PATH = envDb;
    process.env.CLAUDE_FLOW_ENABLE_NATIVE_BRIDGE_ON_WINDOWS = '1';

    const initializedPaths: string[] = [];
    __setMemoryBridgeRegistryFactoryForTests(captureRegistry(initializedPaths));

    const result = await initializeMemoryDatabase({
      backend: 'sqlite',
      dbPath: explicitDb,
      force: true,
      migrate: false,
    });
    expect(result.success).toBe(true);
    expect(existsSync(explicitDb)).toBe(true);
    expect(existsSync(envDb)).toBe(false);
    expect(initializedPaths).toEqual([]);
  });

  it('routes checkMemoryInitialization and sql.js fallback CRUD to CLAUDE_FLOW_DB_PATH when dbPath is omitted', async () => {
    const defaultRoot = join(testDir, 'default-root');
    const storeDir = join(testDir, 'store');
    mkdirSync(defaultRoot, { recursive: true });
    mkdirSync(storeDir, { recursive: true });
    const configuredDb = join(storeDir, 'notes.db');

    process.env.CLAUDE_FLOW_MEMORY_PATH = defaultRoot;
    process.env.CLAUDE_FLOW_DB_PATH = configuredDb;
    process.env.CLAUDE_FLOW_DISABLE_BRIDGE = '1';

    const defaultDb = join(defaultRoot, 'memory.db');
    const seedDefault = await initializeMemoryDatabase({
      backend: 'sqlite',
      dbPath: defaultDb,
      force: true,
      migrate: false,
    });
    expect(seedDefault.success).toBe(true);
    expect((await checkMemoryInitialization(defaultDb)).initialized).toBe(true);
    expect((await checkMemoryInitialization()).initialized).toBe(false);

    const init = await initializeMemoryDatabase({
      backend: 'sqlite',
      force: true,
      migrate: false,
    });
    expect(init.success).toBe(true);
    expect((await checkMemoryInitialization()).initialized).toBe(true);

    const stored = await storeEntry({
      key: 'from-mcp',
      value: 'saved through configured db',
      namespace: 'demo',
      upsert: true,
      generateEmbeddingFlag: false,
    });
    expect(stored.success).toBe(true);

    const fetched = await getEntry({ key: 'from-mcp', namespace: 'demo' });
    expect(fetched.success).toBe(true);
    expect(fetched.found).toBe(true);
    expect(fetched.entry?.content).toBe('saved through configured db');

    const listed = await listEntries({ namespace: 'demo' });
    expect(listed.success).toBe(true);
    expect(listed.entries.map((entry) => entry.key)).toContain('from-mcp');

    const deleted = await deleteEntry({ key: 'from-mcp', namespace: 'demo' });
    expect(deleted.success).toBe(true);
    expect(deleted.deleted).toBe(true);

    expect(existsSync(join(defaultRoot, 'agentdb-memory.db'))).toBe(false);
  });
});
