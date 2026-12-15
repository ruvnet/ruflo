/**
 * `issues rebalance --apply` moved every low-progress claim of an overloaded
 * agent while the target had room, so a 5/1 split became 1/5 and the next run
 * flipped it back. It also moved claims that are not open work in progress:
 * completed ones, a pending handoff (whose handoffTo then named the wrong
 * owner's successor) and one waiting for review.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaimService, type Claimant, type ClaimService } from '../src/services/claim-service.js';

const agent = (agentId: string): Claimant => ({ type: 'agent', agentId, agentType: 'coder' });
let dir: string;
let service: ClaimService;

const claimsFile = () => join(dir, '.claude-flow', 'claims', 'claims.json');
type StoredClaim = { issueId: string; status: string; progress: number; claimant: { agentId: string }; handoffTo?: { agentId: string } };
const stored = (): StoredClaim[] => Object.values(JSON.parse(readFileSync(claimsFile(), 'utf8')).claims);
const counts = (): Record<string, number> => {
  const n: Record<string, number> = {};
  for (const c of stored()) n[c.claimant.agentId] = (n[c.claimant.agentId] ?? 0) + 1;
  return n;
};

async function claimMany(prefix: string, owner: string, count: number) {
  for (let i = 0; i < count; i++) await service.claim(`${prefix}-${i}`, agent(owner));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ruflo-rebalance-plan-'));
  service = createClaimService(dir);
  await service.initialize();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('issues rebalance planning', () => {
  it('brings an overloaded agent down to the average, and a second run moves nothing', async () => {
    await claimMany('a', 'a1', 5);
    await claimMany('b', 'b1', 1);

    const first = await service.rebalance('swarm', { apply: true });
    expect(first.moved).toHaveLength(2);
    expect(counts()).toEqual({ a1: 3, b1: 3 });

    const second = await service.rebalance('swarm', { apply: true });
    expect(second.suggested).toHaveLength(0);
    expect(counts()).toEqual({ a1: 3, b1: 3 });
  });

  it('spreads the moves over the least-loaded agents', async () => {
    await claimMany('busy', 'busy', 5);
    await claimMany('x', 'idle-a', 1);
    await claimMany('y', 'idle-b', 1);

    await service.rebalance('swarm', { apply: true });
    expect(counts()).toEqual({ busy: 3, 'idle-a': 2, 'idle-b': 2 });
  });

  it('moves only active claims; completed, handoff and review claims stay with their owner', async () => {
    // Claimed first, so they come first among a1's equally low-progress claims.
    await claimMany('done', 'a1', 2);
    await service.claim('handoff-0', agent('a1'));
    await service.claim('review-0', agent('a1'));
    await claimMany('a', 'a1', 5);
    await claimMany('b', 'b1', 1);
    await service.requestHandoff('handoff-0', agent('a1'), agent('reviewer-1'), 'needs a second pair of eyes');
    await service.requestReview('review-0', [agent('reviewer-1')]);
    // MCP claims_status completes a claim without touching its progress.
    const store = JSON.parse(readFileSync(claimsFile(), 'utf8'));
    for (const id of ['done-0', 'done-1']) Object.assign(store.claims[id], { status: 'completed', progress: 0 });
    writeFileSync(claimsFile(), JSON.stringify(store));

    const result = await service.rebalance('swarm', { apply: true });

    expect(result.moved.length).toBeGreaterThan(0);
    const byId = new Map(stored().map(c => [c.issueId, c]));
    for (const m of result.moved) expect(m.issueId).toMatch(/^a-/);
    for (const id of ['done-0', 'done-1', 'handoff-0', 'review-0']) {
      expect(byId.get(id)!.claimant.agentId).toBe('a1');
    }
    expect(byId.get('handoff-0')!.handoffTo?.agentId).toBe('reviewer-1');
  });

  it('does not count completed claims as load', async () => {
    // a1 has 3 open claims and 6 completed ones; b1 has 2 open claims.
    await claimMany('a', 'a1', 3);
    await claimMany('done', 'a1', 6);
    await claimMany('b', 'b1', 2);
    for (let i = 0; i < 6; i++) await service.updateStatus(`done-${i}`, 'completed');

    const result = await service.rebalance('swarm', { apply: false });
    expect(result.suggested).toHaveLength(0);
  });
});
