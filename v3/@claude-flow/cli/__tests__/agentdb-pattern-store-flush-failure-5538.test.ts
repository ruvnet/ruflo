/**
 * #5538: when only the intelligence module's LocalReasoningBank is registered, bridgeStorePattern stored the
 * pattern, called flushToDisk() and returned success without looking at the result. A failed write (e.g. ENOSPC)
 * left the pattern only in memory, yet agentdb_pattern-store handed back a success receipt.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Switchable fault on the patterns temp file, as in intelligence-flush-failure-4880.test.ts.
const fault = vi.hoisted(() => ({ enospc: false, patternWrites: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const writeFileSync = ((file: unknown, ...rest: unknown[]) => {
    if (typeof file === 'string' && /patterns\.json\..*\.tmp$/.test(file)) {
      fault.patternWrites++;
      if (fault.enospc) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    }
    return (actual.writeFileSync as (...a: unknown[]) => void)(file, ...rest);
  }) as typeof actual.writeFileSync;
  return { ...actual, default: { ...actual, writeFileSync }, writeFileSync };
});

vi.mock('../src/memory/memory-initializer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/memory/memory-initializer.js')>();
  return {
    ...actual,
    generateEmbedding: vi.fn(async () => ({
      embedding: [1, 0, 0], dimensions: 3, model: 'mock-deterministic', backend: 'mock' as const,
    })),
  };
});

const SCRATCH = mkdtempSync(join(tmpdir(), 'pattern-store-flush-5538-'));
let originalCwd: string;

beforeAll(() => {
  originalCwd = process.cwd();
  process.chdir(SCRATCH);
  mkdirSync(join(SCRATCH, '.claude-flow'), { recursive: true });
});

afterAll(async () => {
  const { __setMemoryBridgeRegistryForTests } = await import('../src/memory/memory-bridge.js');
  __setMemoryBridgeRegistryForTests(null);
  try { process.chdir(originalCwd); } catch { /* best-effort */ }
  rmSync(SCRATCH, { recursive: true, force: true });
});

async function useLocalBank() {
  const intel = await import('../src/memory/intelligence.js');
  intel.clearIntelligence();
  rmSync(join(SCRATCH, '.claude-flow', 'neural'), { recursive: true, force: true });
  await intel.initializeIntelligence();
  const bank = intel.getReasoningBank()!;
  const { __setMemoryBridgeRegistryForTests } = await import('../src/memory/memory-bridge.js');
  // Only the local bank is registered, so bridgeStorePattern takes its store()/flushToDisk() branch.
  __setMemoryBridgeRegistryForTests({ get: (name: string) => (name === 'reasoningBank' ? bank : null) });
  return bank;
}

beforeEach(() => {
  fault.enospc = false;
  fault.patternWrites = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  fault.enospc = false;
  vi.restoreAllMocks();
});

describe('#5538 agentdb_pattern-store with a failed LocalReasoningBank flush', () => {
  it('reports the pattern as not persisted when the flush fails', async () => {
    const bank = await useLocalBank();
    const { agentdbPatternStore } = await import('../src/mcp-tools/agentdb-tools.js');
    fault.enospc = true;
    fault.patternWrites = 0;

    const r: any = await agentdbPatternStore.handler({ pattern: 'retry the upload with backoff', type: 'error-recovery' });

    expect(r.success).toBe(false);
    expect(r.persisted).toBe(false);
    expect(r.controller).toBe('reasoningBank');
    expect(r.error).toContain('ENOSPC');
    // The pattern is still in memory under the returned id, and the bank keeps it dirty for a later flush.
    expect(typeof r.patternId).toBe('string');
    expect(bank.getAll().some((p) => p.id === r.patternId)).toBe(true);
    expect(bank.getFlushState().dirty).toBe(true);
    // One attempt, no second write.
    expect(fault.patternWrites).toBe(1);
  });

  it('still reports success after a confirmed flush', async () => {
    const bank = await useLocalBank();
    const { agentdbPatternStore } = await import('../src/mcp-tools/agentdb-tools.js');
    fault.patternWrites = 0;

    const r: any = await agentdbPatternStore.handler({ pattern: 'retry the upload with backoff', type: 'error-recovery' });

    expect(r.success).toBe(true);
    expect(r.controller).toBe('reasoningBank');
    expect(r.persisted).toBeUndefined();
    expect(bank.getAll().some((p) => p.id === r.patternId)).toBe(true);
    expect(bank.getFlushState().dirty).toBe(false);
    expect(fault.patternWrites).toBe(1);
  });
});
