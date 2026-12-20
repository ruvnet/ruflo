/**
 * metaharness_flywheel MCP handler (ADR-322 / ADR-381).
 *
 * The flywheel services, the policy runtime and darwin are mocked so these
 * tests pin only the handler's own argument validation, policy gating and
 * forwarding. Calls without a context are MCP calls; over MCP the project
 * root is pinned to the active project and key files must be inside it.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cwdState = vi.hoisted(() => ({ cwd: '' }));

vi.mock('../src/mcp-tools/types.js', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  getProjectCwd: () => cwdState.cwd,
}));
vi.mock('../src/metaharness/darwin-lib.js', () => ({
  benchVerify: vi.fn(async () => null),
  gepaOp: vi.fn(async () => null),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(() => { throw new Error('Unexpected subprocess'); }),
}));
vi.mock('../src/services/policy-runtime.js', () => ({
  evaluatePolicyRequest: vi.fn(),
}));
vi.mock('../src/services/harness-flywheel-runtime.js', () => ({
  runFlywheelWorker: vi.fn(),
}));
vi.mock('../src/services/flywheel-transaction.js', () => ({
  listFlywheelReceipts: vi.fn(),
  promoteFlywheelCandidate: vi.fn(),
  readFlywheelTransactionState: vi.fn(),
  resetSequentialEvidence: vi.fn(),
  verifyFlywheelLedger: vi.fn(),
}));

import { metaharnessTools } from '../src/mcp-tools/metaharness-tools.js';
import { evaluatePolicyRequest } from '../src/services/policy-runtime.js';
import { runFlywheelWorker } from '../src/services/harness-flywheel-runtime.js';
import {
  listFlywheelReceipts,
  promoteFlywheelCandidate,
  readFlywheelTransactionState,
  resetSequentialEvidence,
  verifyFlywheelLedger,
} from '../src/services/flywheel-transaction.js';

const mockPolicy = vi.mocked(evaluatePolicyRequest);
const mockRun = vi.mocked(runFlywheelWorker);
const mockPromote = vi.mocked(promoteFlywheelCandidate);
const mockReset = vi.mocked(resetSequentialEvidence);
const mockState = vi.mocked(readFlywheelTransactionState);
const mockLedger = vi.mocked(verifyFlywheelLedger);
const mockReceipts = vi.mocked(listFlywheelReceipts);

const PUBLIC_PEM = '-----BEGIN PUBLIC KEY-----\nTESTPUBLIC\n-----END PUBLIC KEY-----\n';
const PRIVATE_PEM = '-----BEGIN PRIVATE KEY-----\nTESTPRIVATE\n-----END PRIVATE KEY-----\n';

let projectDir: string;
let keyDir: string;
let publicKeyPath: string;
let privateKeyPath: string;

function policy(enforcedOutcome: 'allowed' | 'denied' | 'approval_required', reason = 'test-reason') {
  return { enforcedOutcome, outcome: enforcedOutcome, reason, receiptId: 'policy-receipt-1' } as never;
}

async function flywheel(input: Record<string, unknown>, context?: unknown): Promise<any> {
  const tool = metaharnessTools.find(({ name }) => name === 'metaharness_flywheel');
  if (!tool) throw new Error('metaharness_flywheel not registered');
  return (tool.handler as (i: Record<string, unknown>, c?: unknown) => Promise<unknown>)(input, context);
}

beforeEach(() => {
  vi.clearAllMocks();
  projectDir = mkdtempSync(join(tmpdir(), 'flywheel-project-'));
  // Over MCP, key files must be regular files inside the project.
  keyDir = join(projectDir, 'keys');
  mkdirSync(keyDir);
  cwdState.cwd = projectDir;
  publicKeyPath = join(keyDir, 'public.pem');
  privateKeyPath = join(keyDir, 'private.pem');
  writeFileSync(publicKeyPath, PUBLIC_PEM);
  writeFileSync(privateKeyPath, PRIVATE_PEM);
  mockPolicy.mockResolvedValue(policy('allowed'));
  mockRun.mockResolvedValue({ ran: true } as never);
  mockPromote.mockResolvedValue({ success: true } as never);
  mockReset.mockResolvedValue({ success: true } as never);
});

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
});

describe('metaharness_flywheel — dispatch', () => {
  it('rejects an unknown operation with exitCode 2', async () => {
    const r = await flywheel({ operation: 'explode' });
    expect(r.success).toBe(false);
    expect(r.exitCode).toBe(2);
    expect(r.data.reason).toMatch(/unsupported operation: explode/);
    expect(mockPolicy).not.toHaveBeenCalled();
  });

  it('defaults to status and reads state + ledger from the active project cwd', async () => {
    mockState.mockReturnValue({ ledgerHead: 'h', commits: [] } as never);
    mockLedger.mockReturnValue({ ok: true } as never);
    const r = await flywheel({});
    expect(r).toMatchObject({ success: true, exitCode: 0, data: { state: { ledgerHead: 'h' }, ledger: { ok: true } } });
    expect(mockState).toHaveBeenCalledWith(resolve(projectDir));
  });

  it('receipts maps payload fields and reports signed from signature presence', async () => {
    mockReceipts.mockReturnValue([
      { receipt: { payload: { receiptId: 'r1', candidateId: 'c1', decision: 'promote' }, signature: 'sig' }, state: 'pending' },
      { receipt: { payload: { receiptId: 'r2' } }, state: 'promoted' },
    ] as never);
    const r = await flywheel({ operation: 'receipts' });
    expect(r.data).toEqual([
      expect.objectContaining({ receiptId: 'r1', candidateId: 'c1', decision: 'promote', signed: true, state: 'pending' }),
      expect.objectContaining({ receiptId: 'r2', signed: false, state: 'promoted' }),
    ]);
  });

  it('history returns only ledgerHead and commits', async () => {
    mockState.mockReturnValue({ ledgerHead: 'h2', commits: [{ id: 1 }], extra: 'x' } as never);
    const r = await flywheel({ operation: 'history' });
    expect(r.data).toEqual({ ledgerHead: 'h2', commits: [{ id: 1 }] });
  });
});

describe('metaharness_flywheel — promote', () => {
  it('requires receiptId before evaluating policy', async () => {
    const r = await flywheel({ operation: 'promote', publicKeyPath, confirm: true });
    expect(r).toMatchObject({ success: false, exitCode: 2 });
    expect(mockPolicy).not.toHaveBeenCalled();
    expect(mockPromote).not.toHaveBeenCalled();
  });

  it('requires publicKeyPath before evaluating policy', async () => {
    const r = await flywheel({ operation: 'promote', receiptId: 'r1', confirm: true });
    expect(r).toMatchObject({ success: false, exitCode: 2 });
    expect(mockPolicy).not.toHaveBeenCalled();
    expect(mockPromote).not.toHaveBeenCalled();
  });

  it.each(['denied', 'approval_required'] as const)('does not promote when policy is %s', async (outcome) => {
    mockPolicy.mockResolvedValue(policy(outcome, 'nope'));
    const r = await flywheel({ operation: 'promote', receiptId: 'r1', publicKeyPath, confirm: true });
    expect(r).toMatchObject({ success: false, exitCode: 1 });
    expect(r.data).toEqual({ reason: `policy-${outcome}:nope`, policyReceiptId: 'policy-receipt-1' });
    expect(mockPromote).not.toHaveBeenCalled();
  });

  it('evaluates a destructive production promote action against the receiptId', async () => {
    await flywheel({ operation: 'promote', receiptId: 'r1', publicKeyPath, approvalIds: ['a1', 2] });
    const [request] = mockPolicy.mock.calls[0];
    expect(request.action).toEqual({
      type: 'metaharness.candidate.promote', resource: 'r1', environment: 'production', destructive: true,
    });
    expect(request.context?.approvalIds).toEqual(['a1', '2']);
  });

  it('promotes with the receiptId and the trusted public key file contents when allowed', async () => {
    const r = await flywheel({ operation: 'promote', receiptId: 'r1', publicKeyPath, confirm: true });
    expect(r).toMatchObject({ success: true, exitCode: 0 });
    expect(mockPromote).toHaveBeenCalledTimes(1);
    const [root, receiptId, opts] = mockPromote.mock.calls[0];
    expect(root).toBe(resolve(projectDir));
    expect(receiptId).toBe('r1');
    expect(opts.confirm).toBe(true);
    expect(opts.trustedPublicKeys).toBeInstanceOf(Set);
    expect([...opts.trustedPublicKeys]).toEqual([PUBLIC_PEM]);
  });

  it('maps a failed promotion to success false / exitCode 1', async () => {
    mockPromote.mockResolvedValue({ success: false } as never);
    const r = await flywheel({ operation: 'promote', receiptId: 'r1', publicKeyPath, confirm: true });
    expect(r).toMatchObject({ success: false, exitCode: 1 });
  });

  it.each([
    [undefined, false],
    [false, false],
    ['true', false],
    [1, false],
    [true, true],
  ])('forwards confirm=%j as %s', async (confirm, expected) => {
    await flywheel({ operation: 'promote', receiptId: 'r1', publicKeyPath, confirm });
    expect(mockPromote.mock.calls[0][2].confirm).toBe(expected);
  });

  it.each([
    [undefined, true],
    [false, true],
    ['true', true],
    [true, false],
  ])('allowAggregateEvidence=%j → requirePairedEvidence=%s (strict by default)', async (allow, expected) => {
    await flywheel({ operation: 'promote', receiptId: 'r1', publicKeyPath, allowAggregateEvidence: allow });
    expect(mockPromote.mock.calls[0][2].requirePairedEvidence).toBe(expected);
  });
});

describe('metaharness_flywheel — evidence-reset', () => {
  it.each([undefined, '', '   \n\t'])('rejects reason=%j with exitCode 2 before policy evaluation', async (reason) => {
    const r = await flywheel({ operation: 'evidence-reset', reason, confirm: true });
    expect(r).toMatchObject({ success: false, exitCode: 2 });
    expect(mockPolicy).not.toHaveBeenCalled();
    expect(mockReset).not.toHaveBeenCalled();
  });

  it.each(['denied', 'approval_required'] as const)('does not reset when policy is %s', async (outcome) => {
    mockPolicy.mockResolvedValue(policy(outcome));
    const r = await flywheel({ operation: 'evidence-reset', reason: 'drift', confirm: true });
    expect(r).toMatchObject({ success: false, exitCode: 1 });
    expect(r.data.reason).toBe(`policy-${outcome}:test-reason`);
    expect(mockReset).not.toHaveBeenCalled();
  });

  it('evaluates a destructive reset action scoped to the project root', async () => {
    await flywheel({ operation: 'evidence-reset', reason: 'drift' });
    const [request] = mockPolicy.mock.calls[0];
    expect(request.action).toEqual({
      type: 'metaharness.evidence.reset', resource: resolve(projectDir), environment: 'production', destructive: true,
    });
  });

  it('resets with the trimmed reason and confirm flag when allowed', async () => {
    const r = await flywheel({ operation: 'evidence-reset', reason: '  new anchor set  ', confirm: true });
    expect(r).toMatchObject({ success: true, exitCode: 0 });
    expect(mockReset).toHaveBeenCalledWith(resolve(projectDir), { confirm: true, reason: 'new anchor set' });
  });

  it('forwards string confirm "true" as false', async () => {
    await flywheel({ operation: 'evidence-reset', reason: 'drift', confirm: 'true' });
    expect(mockReset.mock.calls[0][1].confirm).toBe(false);
  });
});

describe('metaharness_flywheel — run', () => {
  it('rejects privateKeyPath without publicKeyPath', async () => {
    const r = await flywheel({ operation: 'run', privateKeyPath });
    expect(r).toMatchObject({ success: false, exitCode: 2 });
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('rejects publicKeyPath without privateKeyPath', async () => {
    const r = await flywheel({ operation: 'run', publicKeyPath });
    expect(r).toMatchObject({ success: false, exitCode: 2 });
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('passes both PEM contents through when both paths are given', async () => {
    await flywheel({ operation: 'run', privateKeyPath, publicKeyPath });
    const [, opts] = mockRun.mock.calls[0];
    expect(opts.receiptPrivateKeyPem).toBe(PRIVATE_PEM);
    expect(opts.receiptPublicKeyPem).toBe(PUBLIC_PEM);
  });

  it('uses documented defaults and does not evaluate policy in the handler', async () => {
    const r = await flywheel({ operation: 'run' });
    expect(r).toMatchObject({ success: true, exitCode: 0 });
    expect(mockRun).toHaveBeenCalledWith(resolve(projectDir), expect.objectContaining({
      optInOverride: true,
      sample: 40,
      proposer: 'auto',
      maxConcurrency: 2,
      evaluationTimeoutMs: 120_000,
      receiptPrivateKeyPem: undefined,
      receiptPublicKeyPem: undefined,
    }));
    expect(mockPolicy).not.toHaveBeenCalled();
  });

  it('maps ran=false to success false / exitCode 1', async () => {
    mockRun.mockResolvedValue({ ran: false, reason: 'x' } as never);
    const r = await flywheel({ operation: 'run' });
    expect(r).toMatchObject({ success: false, exitCode: 1 });
  });
});

describe('metaharness_flywheel — projectRoot over MCP', () => {
  // The root also selects the policy store that judges promote and
  // evidence-reset, so over MCP it must be the active project: otherwise a
  // caller could pick the policy that rules on its own destructive action.
  it.each(['promote', 'evidence-reset', 'run', 'status', 'receipts', 'history'])(
    'refuses a caller-chosen projectRoot outside the project for %s',
    async (operation) => {
      const otherRoot = mkdtempSync(join(tmpdir(), 'flywheel-other-'));
      try {
        const r = await flywheel({ operation, projectRoot: otherRoot, receiptId: 'r1', publicKeyPath, reason: 'drift', confirm: true });
        expect(r).toMatchObject({ success: false, exitCode: 2 });
        expect(r.data.reason).toMatch(/projectRoot must be the active project/);
        expect(mockPolicy).not.toHaveBeenCalled();
        expect(mockPromote).not.toHaveBeenCalled();
        expect(mockReset).not.toHaveBeenCalled();
        expect(mockRun).not.toHaveBeenCalled();
        expect(mockState).not.toHaveBeenCalled();
      } finally {
        rmSync(otherRoot, { recursive: true, force: true });
      }
    },
  );

  it('refuses a subdirectory of the project, which could hold a planted policy store', async () => {
    const sub = join(projectDir, 'sub');
    mkdirSync(sub);
    const r = await flywheel({ operation: 'promote', projectRoot: sub, receiptId: 'r1', publicKeyPath, confirm: true });
    expect(r).toMatchObject({ success: false, exitCode: 2 });
    expect(mockPolicy).not.toHaveBeenCalled();
  });

  it('accepts projectRoot naming the active project itself, and evaluates policy there', async () => {
    await flywheel({ operation: 'promote', projectRoot: projectDir, receiptId: 'r1', publicKeyPath, confirm: true });
    expect(mockPolicy.mock.calls[0][1]).toBe(resolve(projectDir));
    expect(mockPromote.mock.calls[0][0]).toBe(resolve(projectDir));
  });

  it('keeps the operator-chosen projectRoot for a local CLI call', async () => {
    const { localCliContext } = await import('../src/mcp-tools/path-containment.js');
    const otherRoot = mkdtempSync(join(tmpdir(), 'flywheel-other-'));
    try {
      await flywheel({ operation: 'evidence-reset', projectRoot: otherRoot, reason: 'drift' }, localCliContext());
      expect(mockPolicy.mock.calls[0][1]).toBe(resolve(otherRoot));
      expect(mockReset.mock.calls[0][0]).toBe(resolve(otherRoot));
    } finally {
      rmSync(otherRoot, { recursive: true, force: true });
    }
  });
});

describe('metaharness_flywheel — key files over MCP', () => {
  it('refuses a public key outside the project for promote, before the policy check', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'flywheel-keys-'));
    try {
      const outsideKey = join(outside, 'public.pem');
      writeFileSync(outsideKey, PUBLIC_PEM);
      const r = await flywheel({ operation: 'promote', receiptId: 'r1', publicKeyPath: outsideKey, confirm: true });
      expect(r).toMatchObject({ success: false, exitCode: 2 });
      expect(r.data.reason).toMatch(/publicKeyPath/);
      expect(mockPolicy).not.toHaveBeenCalled();
      expect(mockPromote).not.toHaveBeenCalled();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses key files outside the project for run', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'flywheel-keys-'));
    try {
      writeFileSync(join(outside, 'private.pem'), PRIVATE_PEM);
      const r = await flywheel({ operation: 'run', privateKeyPath: join(outside, 'private.pem'), publicKeyPath });
      expect(r).toMatchObject({ success: false, exitCode: 2 });
      expect(mockRun).not.toHaveBeenCalled();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a missing key file instead of throwing', async () => {
    const r = await flywheel({ operation: 'promote', receiptId: 'r1', publicKeyPath: join(projectDir, 'nope.pem'), confirm: true });
    expect(r).toMatchObject({ success: false, exitCode: 2 });
  });
});

describe('metaharness_flywheel — numeric run options', () => {
  it.each([
    ['sample', 'abc'],
    ['sample', 0],
    ['sample', 1.5],
    ['sample', Number.POSITIVE_INFINITY],
    ['maxConcurrency', 'abc'],
    ['maxConcurrency', 0],
    ['maxConcurrency', 2.5],
    ['timeoutMs', 'abc'],
    ['timeoutMs', -1],
    ['timeoutMs', Number.NaN],
  ])('rejects %s = %s with exitCode 2 and never runs the worker', async (field, value) => {
    const r = await flywheel({ operation: 'run', [field]: value });
    expect(r).toMatchObject({ success: false, exitCode: 2 });
    expect(r.data.reason).toContain(field);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('accepts numeric strings and forwards numbers', async () => {
    await flywheel({ operation: 'run', sample: '12', maxConcurrency: '3', timeoutMs: '5000' });
    expect(mockRun.mock.calls[0][1]).toMatchObject({ sample: 12, maxConcurrency: 3, evaluationTimeoutMs: 5000 });
  });
});
