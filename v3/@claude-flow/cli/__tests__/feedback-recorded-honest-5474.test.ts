/**
 * #5474 — bridgeRecordFeedback returned `success: true` with
 * `controller: 'none'` and `updated: 0` when every controller refused the
 * feedback, and a trajectory-only recording was indistinguishable from one
 * whose feedback entry was actually stored. The hook consumers map
 * `success` to `feedback.recorded`, so a refused store still read as
 * recorded.
 *
 * Pins the honest shape: `success` means at least one controller accepted
 * the feedback, and `stored` separately says whether the feedback entry
 * itself was written. A missing or thrown store result is a refused store,
 * not a reason to erase controllers that already recorded.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const recordTrajectory = vi.fn(async (): Promise<boolean> => false);
vi.mock('../src/memory/intelligence.js', () => ({
  recordTrajectory,
  recordSignalProcessed: vi.fn(),
}));
vi.mock('../src/memory/memory-initializer.js', () => ({
  generateLocalEmbedding: vi.fn(async () => ({
    embedding: [],
    dimensions: 0,
    model: 'test',
    backend: 'mock',
  })),
}));

import {
  __setMemoryBridgeRegistryForTests,
  bridgeRecordFeedback,
} from '../src/memory/memory-bridge.js';

type StoreOutcome = 'stored' | 'refused' | 'missing' | 'thrown';

function registryFor(store: StoreOutcome) {
  const db = {
    exec: vi.fn(),
    prepare: vi.fn(() => ({
      run: () => ({ changes: 1 }),
      get: () => undefined,
      all: () => [],
    })),
  };
  return {
    getAgentDB: () => {
      if (store === 'thrown') throw new Error('registry gone');
      if (store === 'missing') return null;
      return { database: db, embedder: null };
    },
    get: (name: string) =>
      name === 'mutationGuard' && store === 'refused'
        ? { validate: () => ({ allowed: false, reason: 'refused by test guard' }) }
        : null,
  };
}

async function record(trajectory: boolean, store: StoreOutcome) {
  recordTrajectory.mockResolvedValue(trajectory);
  __setMemoryBridgeRegistryForTests(registryFor(store));
  return bridgeRecordFeedback({
    taskId: 'sample',
    task: 'check',
    success: true,
    quality: 0.8,
    duration: 10,
  });
}

afterEach(() => __setMemoryBridgeRegistryForTests(null));

describe('#5474 bridgeRecordFeedback reports only accepted recordings', () => {
  it.each([
    // trajectory, store, expected
    [false, 'refused', { success: false, controller: 'none', updated: 0, stored: false }],
    [false, 'stored', { success: true, controller: 'bridge-store', updated: 1, stored: true }],
    [true, 'refused', { success: true, controller: 'intelligence', updated: 1, stored: false }],
    [
      true,
      'stored',
      { success: true, controller: 'intelligence+bridge-store', updated: 2, stored: true },
    ],
  ] as const)(
    'trajectory=%s store=%s',
    async (trajectory, store, expected) => {
      await expect(record(trajectory, store)).resolves.toEqual(expected);
    },
  );

  it('a missing store result is not a stored entry, but keeps the trajectory', async () => {
    await expect(record(true, 'missing')).resolves.toEqual({
      success: true,
      controller: 'intelligence',
      updated: 1,
      stored: false,
    });
  });

  it('a thrown store does not erase a recorded trajectory', async () => {
    await expect(record(true, 'thrown')).resolves.toEqual({
      success: true,
      controller: 'intelligence',
      updated: 1,
      stored: false,
    });
  });

  it('a thrown store with no other controller is a failed recording, not null', async () => {
    await expect(record(false, 'thrown')).resolves.toEqual({
      success: false,
      controller: 'none',
      updated: 0,
      stored: false,
    });
  });
});
