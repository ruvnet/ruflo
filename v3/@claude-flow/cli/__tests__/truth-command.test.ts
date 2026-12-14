/**
 * #640 — `ruflo truth` and `ruflo verify init/check` surfaces.
 *
 * These drive the command actions directly (same pattern as pair-command) so
 * the enforcement exit codes are exercised without starting a CLI process.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { truthCommand } from '../src/commands/truth.js';
import { verifyCommand } from '../src/commands/verify.js';
import type { Command, CommandContext, ParsedFlags } from '../src/types.js';

let cwd: string;

function ctx(flags: ParsedFlags = { _: [] }, args: string[] = []): CommandContext {
  return { args, flags, cwd, interactive: false };
}

function sub(command: Command, name: string) {
  const found = command.subcommands!.find(s => s.name === name);
  if (!found?.action) throw new Error(`missing subcommand ${name}`);
  return found.action;
}

const greenEvidence = JSON.stringify({
  test_results: { passed: 100, total: 100 },
  lint_results: { errors: 0 },
  type_results: { errors: 0 },
  build_results: { success: true },
});

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'truth-command-test-'));
});

afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
});

describe('ruflo truth — registry', () => {
  it('is wired into the lazy command loader map', () => {
    const registry = fs.readFileSync(new URL('../src/commands/index.ts', import.meta.url), 'utf-8');
    expect(registry).toContain("truth: () => import('./truth.js')");
    expect(truthCommand.subcommands?.map(s => s.name)).toEqual(['score', 'history', 'reliability', 'report']);
  });
});

describe('ruflo truth score', () => {
  const score = () => sub(truthCommand, 'score');

  it('requires an agent id', async () => {
    const result = await score()(ctx({ _: [], evidence: greenEvidence }));
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
  });

  it('refuses a claim with no evidence', async () => {
    const result = await score()(ctx({ _: [], agent: 'coder-1', json: true }));
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
  });

  it('scores green evidence as a pass', async () => {
    const result = await score()(ctx({ _: [], agent: 'coder-1', task: 'task-1', evidence: greenEvidence, json: true }));
    expect(result.success).toBe(true);
    expect((result.data as { truth_score: number }).truth_score).toBe(1);
  });

  it('--enforce exits non-zero when evidence misses the threshold', async () => {
    const result = await score()(ctx({
      _: [],
      agent: 'coder-1',
      task: 'task-1',
      evidence: JSON.stringify({ test_results: { passed: 11, total: 100 } }),
      enforce: true,
      json: true,
    }));
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect((result.data as { passed: boolean }).passed).toBe(false);
  });

  it('scores a false claim against reality', async () => {
    const result = await score()(ctx({
      _: [],
      agent: 'coder-1',
      claim: JSON.stringify({ tests_pass: true }),
      reality: JSON.stringify({ tests_pass: false }),
      json: true,
    }));
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ truth_score: 0, passed: false });
  });

  it('stores and then reads history and reliability', async () => {
    await score()(ctx({
      _: [],
      agent: 'coder-1',
      task: 'task-1',
      evidence: greenEvidence,
      store: true,
      json: true,
    }));
    const history = await sub(truthCommand, 'history')(ctx({ _: [], agent: 'coder-1', json: true }));
    expect((history.data as unknown[]).length).toBe(1);

    const reliability = await sub(truthCommand, 'reliability')(ctx({ _: [], agent: 'coder-1', json: true }));
    expect((reliability.data as { sample_size: number }).sample_size).toBe(1);
  });
});

describe('ruflo truth report', () => {
  it('returns an empty but truthful report', async () => {
    const result = await sub(truthCommand, 'report')(ctx({ _: [], format: 'json' }));
    expect(result.success).toBe(true);
    expect((result.data as { total_verifications: number }).total_verifications).toBe(0);
  });

  it('writes an exported report', async () => {
    const result = await sub(truthCommand, 'report')(ctx({ _: [], format: 'json', export: 'truth.json' }));
    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(cwd, 'truth.json'))).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(path.join(cwd, 'truth.json'), 'utf8'));
    expect(parsed.total_verifications).toBe(0);
  });
});

describe('ruflo verify init/check', () => {
  it('init writes the verification policy and score store', async () => {
    const result = await sub(verifyCommand, 'init')(ctx({ _: [], mode: 'strict', threshold: 0.95, json: true }));
    expect(result.success).toBe(true);
    const configPath = path.join(cwd, '.claude', 'config', 'verification.json');
    expect(fs.existsSync(configPath)).toBe(true);
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(config.mode).toBe('strict');
    expect(config.truth_threshold).toBe(0.95);
    expect(fs.existsSync(path.join(cwd, '.claude-flow', 'memory', 'truth-scores'))).toBe(true);
  });

  it('check rejects a claim without evidence', async () => {
    const result = await sub(verifyCommand, 'check')(ctx({ _: [], agent: 'coder-1', json: true }));
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
  });

  it('check enforces green evidence and fails partial evidence', async () => {
    const passing = await sub(verifyCommand, 'check')(ctx({ _: [], agent: 'coder-1', evidence: greenEvidence, json: true }));
    expect(passing.success).toBe(true);

    const failing = await sub(verifyCommand, 'check')(ctx({
      _: [],
      agent: 'coder-1',
      evidence: JSON.stringify({ test_results: { passed: 1, total: 10 } }),
      json: true,
    }));
    expect(failing.success).toBe(false);
    expect(failing.exitCode).toBe(1);
  });
});