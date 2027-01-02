/**
 * verifyLedger({ reuseVerified: true }) re-checks linkage and the anchor but
 * skips re-hashing receipts this engine instance already authenticated. The
 * runtime uses it for the check after an operation inside one locked
 * transaction, which previously re-hashed the whole retained window.
 */
import { describe, expect, it, vi } from 'vitest';
import { AgenticPolicyEngine, createLegacyCompatibleState, type PolicyRequest } from '../src/policy/index.js';

const request = (): PolicyRequest => ({
  identity: { id: 'agent:coder', type: 'agent', roles: ['developer'] },
  action: { type: 'memory.read', resource: 'memory_search', environment: 'development' },
});

function engineWith(receipts: number): AgenticPolicyEngine {
  const seed = AgenticPolicyEngine.fromState(createLegacyCompatibleState());
  for (let i = 0; i < receipts; i++) seed.evaluate(request());
  return AgenticPolicyEngine.fromState(seed.exportState());
}

describe('verifyLedger reuseVerified', () => {
  it('re-hashes only receipts this instance has not verified', () => {
    const engine = engineWith(5);
    const spy = vi.spyOn(engine, 'verifyReceipt');
    expect(engine.verifyLedger().valid).toBe(true);
    expect(spy).toHaveBeenCalledTimes(5);

    spy.mockClear();
    engine.evaluate(request());
    const second = engine.verifyLedger({ reuseVerified: true });
    expect(second).toMatchObject({ valid: true, length: 6 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('verifies everything without the option, and on a fresh instance', () => {
    const engine = engineWith(4);
    const spy = vi.spyOn(engine, 'verifyReceipt');
    engine.verifyLedger();
    spy.mockClear();
    engine.verifyLedger();
    expect(spy).toHaveBeenCalledTimes(4);

    const fresh = engineWith(4);
    const freshSpy = vi.spyOn(fresh, 'verifyReceipt');
    expect(fresh.verifyLedger({ reuseVerified: true }).valid).toBe(true);
    expect(freshSpy).toHaveBeenCalledTimes(4);
  });

  it('still rejects a receipt whose hash changed after it was verified', () => {
    const engine = engineWith(4);
    expect(engine.verifyLedger().valid).toBe(true);
    const receipts = (engine as unknown as { state: { receipts: Array<{ hash: string }> } }).state.receipts;
    receipts[1]!.hash = 'f'.repeat(64);
    const result = engine.verifyLedger({ reuseVerified: true });
    expect(result.valid).toBe(false);
  });

  it('still rejects a truncated chain', () => {
    const engine = engineWith(4);
    expect(engine.verifyLedger().valid).toBe(true);
    (engine as unknown as { state: { receipts: unknown[] } }).state.receipts.pop();
    expect(engine.verifyLedger({ reuseVerified: true })).toMatchObject({ valid: false, error: 'policy-ledger-truncated' });
  });
});
