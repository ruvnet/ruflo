import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRATCH = mkdtempSync(join(tmpdir(), 'neural-dedup-5227-'));
let originalCwd: string;
let originalProjectCwd: string | undefined;

beforeAll(() => {
  originalCwd = process.cwd();
  originalProjectCwd = process.env.CLAUDE_FLOW_CWD;
  process.env.CLAUDE_FLOW_CWD = SCRATCH;
  process.chdir(SCRATCH);
});

afterAll(() => {
  try { process.chdir(originalCwd); } catch { /* */ }
  if (originalProjectCwd === undefined) delete process.env.CLAUDE_FLOW_CWD;
  else process.env.CLAUDE_FLOW_CWD = originalProjectCwd;
  try { rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* */ }
});

describe('storeNeuralPatterns deduplication (#5227)', () => {
  it('stores the same two items only once across repeated calls', async () => {
    const { getNeuralStoreStats, storeNeuralPatterns } = await import('../src/mcp-tools/neural-tools.js');
    const type = 'dedup-5227-repeated';
    const items = [
      { name: 'repeated-a', type, content: 'content a' },
      { name: 'repeated-b', type, content: 'content b' },
    ];

    expect(await storeNeuralPatterns(items)).toEqual({ stored: 2, total: 2, duplicates: 0 });
    expect(await storeNeuralPatterns(items)).toEqual({ stored: 0, total: 2, duplicates: 2 });
    expect(await storeNeuralPatterns(items)).toEqual({ stored: 0, total: 2, duplicates: 2 });
    expect(getNeuralStoreStats().byType[type]).toBe(2);
  });

  it('deduplicates repeated items within one call', async () => {
    const { getNeuralStoreStats, storeNeuralPatterns } = await import('../src/mcp-tools/neural-tools.js');
    const type = 'dedup-5227-same-call';
    const item = { name: 'same-call', type, content: 'same content' };

    expect(await storeNeuralPatterns([item, item])).toEqual({ stored: 1, total: 2, duplicates: 1 });
    expect(getNeuralStoreStats().byType[type]).toBe(1);
  });

  it('keeps different content or types distinct', async () => {
    const { getNeuralStoreStats, storeNeuralPatterns } = await import('../src/mcp-tools/neural-tools.js');
    const type = 'dedup-5227-distinct-content';
    const otherType = 'dedup-5227-distinct-type';

    expect(await storeNeuralPatterns([
      { name: 'shared-name', type, content: 'content one' },
      { name: 'shared-name', type, content: 'content two' },
      { name: 'shared-name', type: otherType, content: 'content one' },
    ])).toEqual({ stored: 3, total: 3, duplicates: 0 });
    expect(getNeuralStoreStats().byType[type]).toBe(2);
    expect(getNeuralStoreStats().byType[otherType]).toBe(1);
  });

  it('matches missing content to explicit content equal to the name', async () => {
    const { getNeuralStoreStats, storeNeuralPatterns } = await import('../src/mcp-tools/neural-tools.js');
    const type = 'dedup-5227-name-fallback';

    expect(await storeNeuralPatterns([
      { name: 'fallback-name', type, content: 'fallback-name' },
    ])).toEqual({ stored: 1, total: 1, duplicates: 0 });
    expect(await storeNeuralPatterns([
      { name: 'fallback-name', type },
    ])).toEqual({ stored: 0, total: 1, duplicates: 1 });
    expect(getNeuralStoreStats().byType[type]).toBe(1);
  });

  it('deduplicates names after the stored 200-character truncation', async () => {
    const { getNeuralStoreStats, storeNeuralPatterns } = await import('../src/mcp-tools/neural-tools.js');
    const type = 'dedup-5227-long-name';
    const name = 'n'.repeat(250);

    expect(await storeNeuralPatterns([{ name, type }])).toEqual({ stored: 1, total: 1, duplicates: 0 });
    expect(await storeNeuralPatterns([{ name, type }])).toEqual({ stored: 0, total: 1, duplicates: 1 });
    expect(getNeuralStoreStats().byType[type]).toBe(1);
  });

  it('matches a legacy row whose missing content falls back to its name', async () => {
    const { getNeuralStoreStats, storeNeuralPatterns } = await import('../src/mcp-tools/neural-tools.js');
    const type = 'dedup-5227-legacy-row';
    const neuralDir = join(SCRATCH, '.claude-flow', 'neural');
    mkdirSync(neuralDir, { recursive: true });
    writeFileSync(join(neuralDir, 'models.json'), JSON.stringify({
      models: {},
      patterns: {
        'legacy-1': {
          id: 'legacy-1',
          name: 'legacy-name',
          type,
          embedding: [],
          metadata: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          usageCount: 0,
        },
      },
      version: '3.0.0',
    }));

    expect(await storeNeuralPatterns([
      { name: 'legacy-name', type, content: 'legacy-name' },
    ])).toEqual({ stored: 0, total: 1, duplicates: 1 });
    expect(getNeuralStoreStats().byType[type]).toBe(1);
  });
});
