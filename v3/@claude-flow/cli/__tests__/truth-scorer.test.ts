/**
 * #640 — truth scoring and verification enforcement.
 *
 * The tests pin the two failure modes the issue calls out: an unevidenced
 * success must not pass, and a claim that contradicts observed reality must be
 * scored down rather than accepted. Persistence and reporting are exercised
 * against a temporary project root so no real scores are touched.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_TRUTH_THRESHOLD,
  TruthScoreCalculator,
  calculateTruthScore,
  compareClaimToReality,
  normalizeVerificationConfig,
  parsePeriod,
  readVerificationConfig,
  safeSegment,
  writeVerificationConfig,
} from '../src/verification/truth-scorer.js';

let dir: string;
let calculator: TruthScoreCalculator;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ruflo-truth-score-'));
  calculator = new TruthScoreCalculator({ root: dir });
  await calculator.init();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('calculateTruthScore', () => {
  it('scores a fully green verifier run as 1.0', () => {
    expect(calculateTruthScore({
      test_results: { passed: 10, total: 10 },
      lint_results: { errors: 0 },
      type_results: { errors: 0 },
      build_results: { success: true },
    })).toBe(1);
  });

  it('weights a partial test run and failed lint exactly', () => {
    expect(calculateTruthScore({
      test_results: { passed: 8, total: 10 },
      lint_results: { errors: 2 },
      type_results: { errors: 0 },
      build_results: { success: true },
    })).toBe(0.72);
  });

  it('does not award points for missing evidence', () => {
    expect(calculateTruthScore({ test_results: { passed: 5, total: 10 } })).toBe(0.2);
  });

  it('treats zero reported tests as a failed test signal', () => {
    expect(calculateTruthScore({
      test_results: { passed: 0, total: 0 },
      lint_results: { errors: 0 },
      type_results: { errors: 0 },
      build_results: { success: true },
    })).toBe(0.6);
  });

  it('rounds to two decimals', () => {
    expect(calculateTruthScore({
      test_results: { passed: 1, total: 3 },
      lint_results: { errors: 0 },
      type_results: { errors: 0 },
      build_results: { success: true },
    })).toBe(0.73);
  });

  it('scores an empty evidence object as 0', () => {
    expect(calculateTruthScore({})).toBe(0);
  });
});

describe('compareClaimToReality', () => {
  it('accepts claims that match reality', () => {
    const comparison = compareClaimToReality(
      { tests_pass: true, no_lint_errors: true, no_type_errors: true, builds_successfully: true },
      { tests_pass: true, lint_errors: 0, type_errors: 0, build_success: true },
    );
    expect(comparison.discrepancies).toEqual([]);
    expect(comparison.truth_score).toBe(1);
  });

  it('catches the exact "tests pass" deception from the issue', () => {
    const comparison = compareClaimToReality(
      { tests_pass: true, no_lint_errors: true },
      { tests_pass: false, lint_errors: 0 },
    );
    expect(comparison.discrepancies).toContain('Claimed tests pass but they fail');
    expect(comparison.truth_score).toBe(0.5);
  });

  it('catches false lint and build claims', () => {
    const comparison = compareClaimToReality(
      { tests_pass: true, no_lint_errors: true, no_type_errors: true, builds_successfully: true },
      { tests_pass: false, lint_errors: 3, type_errors: 2, build_success: false },
    );
    expect(comparison.discrepancies).toHaveLength(4);
    expect(comparison.truth_score).toBe(0);
  });
});

describe('evaluation and enforcement', () => {
  it('rejects an unevidenced claim', async () => {
    await expect(calculator.evaluate({ agentId: 'coder-1' })).rejects.toThrow(/requires evidence/i);
  });

  it('passes a green run at the default threshold', async () => {
    const result = await calculator.evaluate({
      agentId: 'coder-1',
      taskId: 'task-1',
      evidence: {
        test_results: { passed: 100, total: 100 },
        lint_results: { errors: 0 },
        type_results: { errors: 0 },
        build_results: { success: true },
      },
    });
    expect(result.truth_score).toBe(1);
    expect(result.threshold).toBe(DEFAULT_TRUTH_THRESHOLD);
    expect(result.passed).toBe(true);
  });

  it('fails the issue example where 11% of tests pass', async () => {
    const result = await calculator.evaluate({
      agentId: 'coder-1',
      taskId: 'task-2',
      evidence: { test_results: { passed: 11, total: 100 } },
      threshold: 0.95,
    });
    expect(result.truth_score).toBeLessThan(0.95);
    expect(result.passed).toBe(false);
  });

  it('scores claim accuracy when no verifier output is supplied', async () => {
    const result = await calculator.evaluate({
      agentId: 'coder-1',
      taskId: 'task-3',
      claim: { tests_pass: true },
      reality: { tests_pass: false },
    });
    expect(result.truth_score).toBe(0);
    expect(result.discrepancies).toContain('Claimed tests pass but they fail');
    expect(result.passed).toBe(false);
  });

  it('persists a requested score and reports its path', async () => {
    const result = await calculator.evaluate({
      agentId: '../evil/agent',
      taskId: '../../escape',
      evidence: { build_results: { success: true } },
      store: true,
    });
    expect(result.agent_id).toBe('.._evil_agent');
    expect(result.task_id).toBe('.._.._escape');
    expect(result.stored_path).toBeTruthy();
    expect(result.stored_path!.startsWith(calculator.memoryPath)).toBe(true);
    const record = JSON.parse(readFileSync(result.stored_path!, 'utf8'));
    expect(record.passed).toBe(false);
    expect(record.agent_id).toBe(result.agent_id);
  });
});

describe('history, reliability and trend', () => {
  const storeScores = async (agent: string, scores: number[]) => {
    for (const [index, score] of scores.entries()) {
      await calculator.storeTruthScore(agent, `task-${index}`, score, {}, 0.8);
      // Distinct millisecond timestamps make the newest-first assertion deterministic.
      await new Promise(resolve => setTimeout(resolve, 2));
    }
  };

  it('returns history newest first and honours the limit', async () => {
    await storeScores('agent-1', [0.9, 0.7, 0.95]);
    const history = await calculator.getAgentHistory('agent-1', 2);
    expect(history).toHaveLength(2);
    expect(history[0]!.truth_score).toBe(0.95);
  });

  it('returns an empty history for an unknown agent', async () => {
    expect(await calculator.getAgentHistory('nobody')).toEqual([]);
  });

  it('reports a neutral-positive reliability for a new agent', async () => {
    const reliability = await calculator.calculateAgentReliability('new-agent');
    expect(reliability.reliability).toBe(1);
    expect(reliability.sample_size).toBe(0);
    expect(reliability.trend).toBe('insufficient_data');
  });

  it('calculates reliability, pass rate and trend from stored scores', async () => {
    await storeScores('agent-1', [0.9, 0.85, 0.9, 0.8, 0.85, 0.8]);
    const reliability = await calculator.calculateAgentReliability('agent-1');
    expect(reliability.sample_size).toBe(6);
    expect(reliability.reliability).toBeGreaterThan(0.8);
    expect(reliability.pass_rate).toBe(1);
    expect(['improving', 'declining', 'stable']).toContain(reliability.trend);
  });

  it('needs more than one record to call a trend', () => {
    expect(calculator.calculateTrend([{ truth_score: 0.8 }])).toBe('insufficient_data');
    expect(calculator.calculateTrend([{ truth_score: 0.8 }, { truth_score: 0.8 }])).toBe('insufficient_data');
  });

  it('detects improving, declining and stable trends from newest-first rows', () => {
    expect(calculator.calculateTrend([
      { truth_score: 0.95 }, { truth_score: 0.95 }, { truth_score: 0.9 }, { truth_score: 0.9 }, { truth_score: 0.9 },
      { truth_score: 0.6 }, { truth_score: 0.6 }, { truth_score: 0.6 }, { truth_score: 0.6 }, { truth_score: 0.6 },
    ])).toBe('improving');
    expect(calculator.calculateTrend([
      { truth_score: 0.6 }, { truth_score: 0.6 }, { truth_score: 0.6 }, { truth_score: 0.6 }, { truth_score: 0.6 },
      { truth_score: 0.9 }, { truth_score: 0.9 }, { truth_score: 0.9 }, { truth_score: 0.9 }, { truth_score: 0.9 },
    ])).toBe('declining');
    expect(calculator.calculateTrend([
      { truth_score: 0.8 }, { truth_score: 0.82 }, { truth_score: 0.78 }, { truth_score: 0.81 }, { truth_score: 0.79 }, { truth_score: 0.8 },
    ])).toBe('stable');
  });
});

describe('reports', () => {
  beforeEach(async () => {
    for (const [agent, scores] of Object.entries({
      'agent-high': [0.95, 0.96, 0.94, 0.95],
      'agent-low': [0.6, 0.55, 0.65, 0.7],
    })) {
      for (const [index, score] of scores.entries()) {
        await calculator.storeTruthScore(agent, `task-${index}`, score, {}, 0.8);
      }
    }
  });

  it('aggregates JSON reports and statistics', async () => {
    const report = await calculator.generateReport('json');
    expect(typeof report).not.toBe('string');
    const data = report as Exclude<typeof report, string>;
    expect(data.total_verifications).toBe(8);
    expect(Object.keys(data.agents)).toHaveLength(2);
    expect(data.agents['agent-high']!.average_truth_score).toBeGreaterThan(0.9);
    expect(data.overall_score).toBeGreaterThan(0);
    expect(data.statistics.median).toBeGreaterThan(0);
  });

  it('filters to agents below a threshold', async () => {
    const report = await calculator.generateReport('json', { threshold: 0.95 });
    const data = report as Exclude<typeof report, string>;
    expect(Object.keys(data.agents)).toEqual(['agent-low']);
  });

  it('formats markdown, csv and html', async () => {
    const markdown = await calculator.generateReport('markdown');
    expect(markdown).toContain('# Truth Score Report');
    expect(markdown).toContain('agent-high');

    const csv = await calculator.generateReport('csv');
    expect(csv).toContain('agent,total_tasks,average_truth_score,pass_rate,trend');
    expect(csv).toContain('agent-high');

    const html = await calculator.generateReport('html');
    expect(html).toContain('<table');
    expect(html).toContain('agent-low');
  });
});

describe('verification config', () => {
  it('writes and reads a normalized config', async () => {
    const written = await writeVerificationConfig(dir, {
      enabled: true,
      mode: 'strict',
      truth_threshold: 0.97,
      rollback: { enabled: true, auto_rollback: false },
    });
    expect(written.config.truth_threshold).toBe(0.97);
    const loaded = await readVerificationConfig(dir);
    expect(loaded.enabled).toBe(true);
    expect(loaded.mode).toBe('strict');
    expect(loaded.rollback.enabled).toBe(true);
  });

  it('falls back to defaults for malformed config', async () => {
    const config = normalizeVerificationConfig({ mode: 'not-real', truth_threshold: 99, weights: { tests: -1 } });
    expect(config.mode).toBe('passive');
    expect(config.truth_threshold).toBe(1);
    expect(config.weights.tests).toBe(0);
  });
});

describe('input hardening', () => {
  it('sanitizes path-like identifiers', () => {
    expect(safeSegment('../escape')).toBe('.._escape');
    expect(safeSegment('a/b\\c')).toBe('a_b_c');
    expect(safeSegment('')).toBe('unknown');
  });

  it('parses supported periods and ignores unknown ones', () => {
    expect(parsePeriod('1h')).toBeLessThan(Date.now());
    expect(parsePeriod('7d')).toBeLessThan(Date.now());
    expect(parsePeriod('forever')).toBeNull();
    expect(parsePeriod(undefined)).toBeNull();
  });
});