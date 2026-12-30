import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issuesCommand } from '../src/commands/issues.js';
import { createClaimService, type Claimant } from '../src/services/claim-service.js';

// `issues rebalance --apply` printed "Rebalancing" and the suggested moves, but
// ClaimService.rebalance() only built suggestions, so nothing was reassigned.
const agent = (agentId: string): Claimant => ({ type: 'agent', agentId, agentType: 'coder' });
const rebalance = issuesCommand.subcommands!.find(c => c.name === 'rebalance')!;
let dir: string;

const owners = (): Record<string, string> => {
  const store = JSON.parse(readFileSync(join(dir, '.claude-flow', 'claims', 'claims.json'), 'utf8'));
  return Object.fromEntries(
    Object.values(store.claims as Record<string, { issueId: string; claimant: { agentId: string } }>)
      .map(c => [c.issueId, c.claimant.agentId]),
  );
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ruflo-issues-rebalance-'));
  const service = createClaimService(dir);
  await service.initialize();
  // Default overloadThreshold is 5: one coder at capacity, two nearly idle.
  for (let i = 0; i < 5; i++) await service.claim(`busy-${i}`, agent('busy'));
  await service.claim('idle-a-0', agent('idle-a'));
  await service.claim('idle-b-0', agent('idle-b'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const run = (flags: Record<string, unknown>) =>
  rebalance.action!({ args: [], flags, cwd: dir, interactive: false } as never);

describe('issues rebalance', () => {
  it('leaves claims where they are without --apply', async () => {
    const before = owners();
    const result = await run({ apply: false });
    expect((result as { data: { suggested: unknown[] } }).data.suggested.length).toBeGreaterThan(0);
    expect(owners()).toEqual(before);
  });

  it('reassigns the suggested claims with --apply', async () => {
    const result = await run({ apply: true }) as {
      data: { moved: Array<{ issueId: string; to: Claimant }> };
    };
    expect(result.data.moved.length).toBeGreaterThan(0);
    const after = owners();
    for (const m of result.data.moved) {
      expect(after[m.issueId]).toBe((m.to as { agentId: string }).agentId);
    }
    expect(Object.values(after).filter(o => o === 'busy').length).toBeLessThan(5);
  });

  it('does not push a target agent past maxClaims', async () => {
    await run({ apply: true });
    const counts = new Map<string, number>();
    for (const o of Object.values(owners())) counts.set(o, (counts.get(o) ?? 0) + 1);
    for (const n of counts.values()) expect(n).toBeLessThanOrEqual(5);
  });
});
