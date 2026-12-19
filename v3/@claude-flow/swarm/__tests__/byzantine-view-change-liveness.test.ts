/**
 * Discriminating regression test for the Dream Cycle 2026-12-19 (swarm) fix:
 * ByzantineConsensus declared `viewChangeTimeoutMs`/`viewChangeTimeout` fields
 * (and `shutdown()` already cleared the timer) but nothing ever armed it, so
 * a stalled or maliciously-silent primary was never automatically replaced
 * via view-change — the view number just stayed frozen forever, with
 * pending proposals only ever expiring through awaitConsensus()'s separate,
 * generic per-proposal timeout. This is PBFT's liveness guarantee (the
 * ability to recover from a bad primary), distinct from the already-known
 * sender-authentication gaps in handlePrePrepare()/handlePrepare().
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createByzantineConsensus, type ByzantineConsensus } from '../src/consensus/byzantine.js';

describe('ByzantineConsensus — automatic view-change on primary silence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('[discriminating] triggers a view change after viewChangeTimeoutMs of primary silence', async () => {
    const backup = createByzantineConsensus('backup-1', { viewChangeTimeoutMs: 1000 });
    try {
      await backup.initialize();
      // isPrimary defaults to false and electPrimary() is never called, so
      // this node is deterministically a backup watching a known peer.
      backup.addNode('primary-1', false);

      const viewChanging = vi.fn();
      const primaryElected = vi.fn();
      backup.on('view.changing', viewChanging);
      backup.on('primary.elected', primaryElected);

      expect(backup.getViewNumber()).toBe(0);
      expect(backup.isPrimary()).toBe(false);

      // No pre-prepare ever arrives (the primary has gone silent).
      await vi.advanceTimersByTimeAsync(1000);

      expect(backup.getViewNumber()).toBe(1);
      expect(viewChanging).toHaveBeenCalledTimes(1);
      expect(primaryElected).toHaveBeenCalled();
    } finally {
      await backup.shutdown();
    }
  });

  it('[control] a healthy primary that keeps sending pre-prepares never gets replaced', async () => {
    const backup = createByzantineConsensus('backup-1', { viewChangeTimeoutMs: 1000 });
    try {
      await backup.initialize();
      backup.addNode('primary-1', false);
      expect(backup.getViewNumber()).toBe(0);

      // Three liveness signals, each well inside the window, spanning more
      // than 2x the timeout in total — must never trigger a view change.
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(700);
        await backup.handlePrePrepare({
          type: 'pre-prepare',
          viewNumber: backup.getViewNumber(),
          sequenceNumber: i + 1,
          digest: `d${i}`,
          senderId: 'primary-1',
          timestamp: new Date(),
          payload: { i },
        });
      }

      expect(backup.getViewNumber()).toBe(0);
    } finally {
      await backup.shutdown();
    }
  });

  it('[control] a node that is itself primary never auto-triggers a view change on itself', async () => {
    const primary = createByzantineConsensus('solo-primary', { viewChangeTimeoutMs: 1000 });
    try {
      await primary.initialize();
      primary.electPrimary(); // sole node -> elects itself
      expect(primary.isPrimary()).toBe(true);

      await vi.advanceTimersByTimeAsync(5000);

      expect(primary.getViewNumber()).toBe(0);
      expect(primary.isPrimary()).toBe(true);
    } finally {
      await primary.shutdown();
    }
  });

  it('[control] shutdown() clears the pending view-change timer (no leaked side effects)', async () => {
    const backup = createByzantineConsensus('backup-1', { viewChangeTimeoutMs: 1000 });
    await backup.initialize();
    backup.addNode('primary-1', false);

    const viewChanging = vi.fn();
    backup.on('view.changing', viewChanging);

    await backup.shutdown();
    await vi.advanceTimersByTimeAsync(5000);

    expect(viewChanging).not.toHaveBeenCalled();
  });

  it('[discriminating] repeated silence keeps advancing the view (cycles through primaries)', async () => {
    const backup = createByzantineConsensus('backup-1', { viewChangeTimeoutMs: 500 });
    try {
      await backup.initialize();
      backup.addNode('peer-a', false);
      backup.addNode('peer-b', false);

      await vi.advanceTimersByTimeAsync(500);
      expect(backup.getViewNumber()).toBe(1);

      // Still silent through the next window too.
      await vi.advanceTimersByTimeAsync(500);
      expect(backup.getViewNumber()).toBe(2);
    } finally {
      await backup.shutdown();
    }
  });
});
