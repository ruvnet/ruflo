/**
 * #5540: evaluateFlywheelCandidate records `evidence.verification.driftThreshold` as the number 0.2, and
 * createFlywheelReceipt copied `input.evidence` unencoded while the candidate policy goes through
 * encodePolicyFractions. A signed evaluation therefore failed the ADR-322C scale-12 rule on its own evidence
 * and produced no receipt.
 */
import { describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateFlywheelCandidate } from '../src/services/harness-flywheel.js';
import { verifyFlywheelReceipt } from '../src/services/flywheel-receipt.js';

const rows = <T>(n: number, f: (id: string) => T) => Array.from({ length: n }, (_, i) => f(String(i)));

describe('#5540 signed flywheel evaluation encodes its own evidence', () => {
  it('signs a receipt the verifier accepts, with driftThreshold as a decimal string', async () => {
    const pair = generateKeyPairSync('ed25519');
    const privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const dir = mkdtempSync(join(tmpdir(), 'flywheel-5540-'));
    try {
      const r = await evaluateFlywheelCandidate(dir, {
        getPatterns: () => rows(12, (id) => ({ id, content: `maple birch cedar tree${id}` })),
        anchorTasks: rows(64, (id) => ({ id, input: { id, q: `q${id}` }, expected: ['hit'] })),
        // Only the evaluator's own alpha=0.6 neighbour finds the answer, so it selects that candidate.
        search: (_q: string, cfg: { alpha: number }) => [{ id: 'doc', name: cfg.alpha === 0.6 ? 'hit' : 'miss' }],
        receiptPrivateKeyPem: privateKeyPem,
        receiptPublicKeyPem: publicKeyPem,
        evaluationTimeoutMs: 0,
      } as any);

      expect(r.reason).not.toMatch(/scale-12/);
      expect(r.ran).toBe(true);
      const receipt = r.receipt!;
      expect(receipt.signature).toBeDefined();
      const verification = receipt.payload.evidence.verification as Record<string, unknown>;
      expect(verification.driftThreshold).toBe('0.2');
      expect(verifyFlywheelReceipt(receipt, new Set([publicKeyPem]))).toEqual({ valid: true, signed: true, errors: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
