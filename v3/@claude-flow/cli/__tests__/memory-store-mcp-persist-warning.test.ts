import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const layer = vi.hoisted(() => ({ storeEntry: vi.fn() }));
vi.mock('../src/memory/memory-initializer.js', () => ({
  storeEntry: layer.storeEntry,
  searchEntries: vi.fn(),
  listEntries: vi.fn(),
  getEntry: vi.fn(),
  deleteEntry: vi.fn(),
  initializeMemoryDatabase: vi.fn(),
  checkMemoryInitialization: vi.fn(async () => ({ initialized: true })),
  getHNSWStatus: vi.fn(() => ({ algorithm: 'brute-force' })),
}));

// Exercise the real MCP response boundary without initializing a database,
// native vector backend, embedder, or model download.
const { memoryTools } = await import('../src/mcp-tools/memory-tools.js');
const store = memoryTools.find(tool => tool.name === 'memory_store')!;
const warning = 'sql.js fallback driver in use — this write may not be durably persisted to disk';
let directory: string;
const input = () => ({ key: 'probe', value: 'synthetic value', dbPath: join(directory, 'memory.db') });

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ruflo-mcp-warning-'));
  layer.storeEntry.mockReset().mockResolvedValue({ success: true, id: 'saved' });
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe('memory_store MCP persistence warnings', () => {
  it('forwards the backend warning without changing write acknowledgement semantics', async () => {
    layer.storeEntry.mockResolvedValue({ success: true, id: 'saved', persistWarning: warning });
    const result = await store.handler({ ...input(), namespace: 'test' });
    expect(result).toMatchObject({ success: true, stored: true, persistWarning: warning });
    expect(result).not.toHaveProperty('durable');
  });

  it('omits the warning when the backend did not supply one', async () => {
    const result = await store.handler(input());
    expect(result).toMatchObject({ success: true, stored: true });
    expect(result).not.toHaveProperty('persistWarning');
    expect(result).not.toHaveProperty('durable');
  });

  it('preserves rejected-write results and errors', async () => {
    layer.storeEntry.mockResolvedValue({ success: false, id: '', error: 'write refused' });
    const result = await store.handler(input());
    expect(result).toMatchObject({ success: false, stored: false, error: 'write refused' });
    expect(result).not.toHaveProperty('persistWarning');
  });

  it('preserves embedding diagnostics alongside the persistence warning', async () => {
    layer.storeEntry.mockResolvedValue({ success: true, id: 'saved', persistWarning: warning, embeddingError: 'model unavailable' });
    const result = await store.handler(input());
    expect(result).toMatchObject({ hasEmbedding: false, persistWarning: warning, embeddingError: 'model unavailable' });
  });
});
