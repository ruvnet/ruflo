/**
 * Dream Cycle 2026-11-29 (swarm) — ByzantineConsensus.handlePrePrepare() must
 * verify the sender is the node's tracked primary before acting on a
 * pre-prepare (PBFT, Castro & Liskov OSDI 1999, §4.2). Before this fix the
 * only check was viewNumber equality, so any non-primary node (or an
 * attacker reaching the transport) could forge a pre-prepare for the
 * current view and the recipient would proceed straight into prepare/commit.
 *
 * Acceptance is observed via the resulting 'message.broadcast' of a
 * 'prepare' message, which handlePrePrepare only emits once it accepts the
 * pre-prepare — a discriminating, behavioral signal rather than a reach
 * into private state.
 */
import { describe, it, expect } from 'vitest';
import { ByzantineConsensus, type ByzantineMessage } from '../src/consensus/byzantine.js';

function prePrepareMsg(overrides: Partial<ByzantineMessage> = {}): ByzantineMessage {
  return {
    type: 'pre-prepare',
    viewNumber: 0,
    sequenceNumber: 1,
    digest: 'a'.repeat(64),
    senderId: 'primary-node',
    timestamp: new Date(),
    payload: { value: 'x' },
    ...overrides,
  };
}

/** A 3-node cluster, from 'replica's perspective, with 'primary-node' explicitly tracked as primary (addNode's own designation API) and 'replica' itself never marked primary. */
function cluster(): ByzantineConsensus {
  const bft = new ByzantineConsensus('replica');
  bft.addNode('primary-node', true);
  bft.addNode('other', false);
  return bft;
}

function sawPrepareBroadcast(events: Array<{ message: ByzantineMessage }>): boolean {
  return events.some((e) => e.message?.type === 'prepare');
}

describe('ByzantineConsensus.handlePrePrepare — sender-is-primary check', () => {
  it('accepts a pre-prepare whose senderId is the tracked primary', async () => {
    const bft = cluster();
    const broadcasts: Array<{ message: ByzantineMessage }> = [];
    bft.on('message.broadcast', (e) => broadcasts.push(e));

    await bft.handlePrePrepare(prePrepareMsg({ senderId: 'primary-node' }));

    expect(sawPrepareBroadcast(broadcasts)).toBe(true);
    await bft.shutdown();
  });

  it('rejects a forged pre-prepare from a known non-primary sender (discriminating)', async () => {
    const bft = cluster();
    const broadcasts: Array<{ message: ByzantineMessage }> = [];
    bft.on('message.broadcast', (e) => broadcasts.push(e));

    // 'other' is a known peer but was never marked primary — forged sender.
    await bft.handlePrePrepare(prePrepareMsg({ senderId: 'other' }));

    expect(sawPrepareBroadcast(broadcasts)).toBe(false);
    await bft.shutdown();
  });

  it('rejects a self-forged pre-prepare (replica falsely claims to be primary) (discriminating)', async () => {
    const bft = cluster();
    const broadcasts: Array<{ message: ByzantineMessage }> = [];
    bft.on('message.broadcast', (e) => broadcasts.push(e));

    await bft.handlePrePrepare(prePrepareMsg({ senderId: 'replica' }));

    expect(sawPrepareBroadcast(broadcasts)).toBe(false);
    await bft.shutdown();
  });

  it('rejects a pre-prepare from a totally unknown sender id (discriminating)', async () => {
    const bft = cluster();
    const broadcasts: Array<{ message: ByzantineMessage }> = [];
    bft.on('message.broadcast', (e) => broadcasts.push(e));

    await bft.handlePrePrepare(prePrepareMsg({ senderId: 'ghost-node' }));

    expect(sawPrepareBroadcast(broadcasts)).toBe(false);
    await bft.shutdown();
  });

  it('control: the pre-existing stale-view guard still rejects a wrong-view message from the correct primary', async () => {
    const bft = cluster();
    const broadcasts: Array<{ message: ByzantineMessage }> = [];
    bft.on('message.broadcast', (e) => broadcasts.push(e));

    // Correct sender, but the message claims view 1 while the node is at view 0
    // (stale/future) — rejected by the unrelated, pre-existing viewNumber check.
    await bft.handlePrePrepare(prePrepareMsg({ senderId: 'primary-node', viewNumber: 1 }));

    expect(sawPrepareBroadcast(broadcasts)).toBe(false);
    await bft.shutdown();
  });

  it('control: a reassigned primary (addNode called again) is accepted; the demoted one is rejected', async () => {
    const bft = cluster();
    // Reassign primary from 'primary-node' to 'other' (demote/promote via addNode,
    // the same API test setups already use to declare a primary explicitly).
    bft.addNode('primary-node', false);
    bft.addNode('other', true);

    const broadcasts: Array<{ message: ByzantineMessage }> = [];
    bft.on('message.broadcast', (e) => broadcasts.push(e));

    await bft.handlePrePrepare(prePrepareMsg({ senderId: 'primary-node', sequenceNumber: 1 }));
    expect(sawPrepareBroadcast(broadcasts)).toBe(false); // demoted, now rejected

    await bft.handlePrePrepare(prePrepareMsg({ senderId: 'other', sequenceNumber: 2 }));
    expect(sawPrepareBroadcast(broadcasts)).toBe(true); // newly promoted, accepted

    await bft.shutdown();
  });
});
