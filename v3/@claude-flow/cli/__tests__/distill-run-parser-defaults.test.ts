/**
 * `memory distill run` gave --batch-size, --dedup-distance, --budget-usd and
 * --judge parser defaults. The parser fills those in on every run, so
 * resolveDistillConfig saw them as explicit flags and they overrode the
 * --aggressive/--conservative presets, the --config file, and the ADR-174
 * default dedup distance (0.2). `memory distill config` has no such defaults,
 * so it printed a config that `run` never used.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { distillCommand, resolveDistillConfig } from '../src/commands/memory-distill.js';
import { CommandParser } from '../src/parser.js';
import type { CommandContext } from '../src/types.js';

const parser = new CommandParser({ allowUnknownFlags: true });
parser.registerCommand(distillCommand);

// Resolve the config the way the CLI does: parse argv (defaults included).
const resolve = (argv: string[]) => {
  const parsed = parser.parse(['distill', ...argv]);
  const resolved = resolveDistillConfig({ args: [], flags: parsed.flags, cwd: process.cwd(), interactive: false } as CommandContext);
  if (!resolved.ok) throw new Error(resolved.error);
  return resolved.config;
};

describe('memory distill run: parsed flags', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'distill-parse-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('uses the ADR-174 default dedup distance', () => {
    expect(resolve(['run'])).toMatchObject({ batchSize: 200, dedupDistance: 0.2, budgetUsd: 0, judge: 'structural' });
  });

  it('applies --aggressive and --conservative', () => {
    expect(resolve(['run', '--aggressive'])).toMatchObject({ batchSize: 500, dedupDistance: 0.3 });
    expect(resolve(['run', '--conservative'])).toMatchObject({ batchSize: 100, dedupDistance: 0.1 });
  });

  it('applies the --config file', () => {
    const file = join(dir, 'distill.json');
    writeFileSync(file, JSON.stringify({ batchSize: 50, dedupDistance: 0.15, budgetUsd: 2, judge: 'fable' }));
    expect(resolve(['run', '--config', file])).toMatchObject({ batchSize: 50, dedupDistance: 0.15, budgetUsd: 2, judge: 'fable' });
  });

  it('still lets explicit flags win', () => {
    expect(resolve(['run', '--aggressive', '--batch-size', '42'])).toMatchObject({ batchSize: 42, dedupDistance: 0.3 });
  });

  it('matches what `memory distill config` reports', () => {
    for (const preset of [[], ['--aggressive'], ['--conservative']]) {
      expect(resolve(['run', ...preset])).toEqual(resolve(['config', ...preset]));
    }
  });
});
