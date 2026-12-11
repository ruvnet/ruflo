/**
 * #640 — verification MCP tools.
 *
 * Covers the three machine surfaces: policy init, evidence-backed scoring with
 * enforcement, and the persisted report. A claim without evidence must be
 * refused rather than silently accepted.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { truthTools } from '../src/mcp-tools/truth-tools.js';

type Tool = {
  name: string;
  handler: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

const findTool = (name: string): Tool => {
  const tool = (truthTools as Tool[]).find(t => t.name === name);
  if (!tool) throw new Error(`MCP tool not registered: ${name}`);
  return tool;
};

let dir: string;
let previous: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ruflo-truth-tools-'));
  previous = process.env.CLAUDE_FLOW_CWD;
  process.env.CLAUDE_FLOW_CWD = dir;
});

afterEach(() => {
  if (previous === undefined) delete process.env.CLAUDE_FLOW_CWD;
  else process.env.CLAUDE_FLOW_CWD = previous;
  rmSync(dir, { recursive: true, force: true });
});

describe('verification_init', () => {
  it('writes the policy and creates the score directory', async () => {
    const result = await findTool('verification_init').handler({
      mode: 'strict',
      truth_threshold: 0.96,
      rollback_enabled: true,
    });
    expect(result.success).toBe(true);
    expect((result.config as { truth_threshold: number }).truth_threshold).toBe(0.96);
  });

  it('rejects an invalid mode', async () => {
    const result = await findTool('verification_init').handler({ mode: 'yolo' });
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

describe('truth_score', () => {
  it('refuses a claim with no evidence', async () => {
    const result = await findTool('truth_score').handler({ agent_id: 'coder-1' });
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('calculates a green score and accepts it', async () => {
    const result = await findTool('truth_score').handler({
      agent_id: 'coder-1',
      task_id: 'task-1',
      evidence: {
        test_results: { passed: 10, total: 10 },
        lint_results: { errors: 0 },
        type_results: { errors: 0 },
        build_results: { success: true },
      },
    });
    expect(result.success).toBe(true);
    expect(result.truth_score).toBe(1);
    expect(result.accepted).toBe(true);
  });

  it('enforce rejects the issue example where most tests fail', async () => {
    const result = await findTool('truth_score').handler({
      agent_id: 'coder-1',
      action: 'enforce',
      evidence: { test_results: { passed: 11, total: 100 } },
    });
    expect(result.success).toBe(false);
    expect(result.accepted).toBe(false);
    expect(result.truth_score).toBeLessThan(0.95);
  });

  it('stores scores so the report can see them', async () => {
    await findTool('truth_score').handler({
      agent_id: 'coder-1',
      task_id: 'task-1',
      evidence: { build_results: { success: true } },
      store: true,
    });
    const report = await findTool('truth_report').handler({ format: 'json' });
    expect(report.success).toBe(true);
    expect((report as { report: { total_verifications: number } }).report.total_verifications).toBe(1);
  });
});

describe('truth_report', () => {
  it('returns an empty report before any scores', async () => {
    const result = await findTool('truth_report').handler({});
    expect(result.success).toBe(true);
    expect((result as { report: { total_verifications: number } }).report.total_verifications).toBe(0);
  });
});