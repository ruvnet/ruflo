/**
 * `performance metrics --format json|prometheus` and `performance benchmark
 * -o json` printed their heading (and the benchmark its spinner result) to
 * stdout before the requested document, so neither could be parsed. The notice
 * about duplicate patterns, printed while `benchmark` loads them, did the same.
 *
 * Runs the real parser, the real actions and the real output formatter, and
 * captures `process.stdout` and `console.log`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { performanceCommand } from '../src/commands/performance.js';
import { CommandParser } from '../src/parser.js';
import type { CommandContext } from '../src/types.js';

const { isTTY } = process.stdout;

afterEach(() => {
  process.stdout.isTTY = isTTY;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function stdoutOf(subcommand: string, ...argv: string[]): Promise<string> {
  const parser = new CommandParser();
  parser.registerCommand(performanceCommand);
  const { flags } = parser.parse(['performance', subcommand, ...argv]);
  const command = performanceCommand.subcommands!.find(c => c.name === subcommand)!;

  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  // vitest replaces the console, so console.log does not reach the spy above.
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const result = await command.action!(
      { args: [], flags, cwd: process.cwd(), interactive: false } as unknown as CommandContext,
    );
    expect(result?.success).toBe(true);
    expect(log).not.toHaveBeenCalled();
  } finally {
    write.mockRestore();
    log.mockRestore();
  }
  return chunks.join('');
}

describe('performance: machine-readable output', () => {
  it('metrics --format json writes one JSON document', async () => {
    const metrics = JSON.parse(await stdoutOf('metrics', '--format', 'json', '-t', '7d'));

    expect(metrics.timeframe).toBe('7d');
    expect(metrics.memory.heapUsed).toBeGreaterThan(0);
  });

  it('metrics -f prometheus writes only comments and samples', async () => {
    const lines = (await stdoutOf('metrics', '-f', 'prometheus')).trimEnd().split('\n');

    expect(lines).toContainEqual(expect.stringMatching(/^claude_flow_heap_used_bytes \d+$/));
    expect(lines.filter(line => !/^(# HELP \w+ .+|\w+ [\d.e+-]+)$/.test(line))).toEqual([]);
  });

  it('benchmark -o json writes one JSON document, also on a terminal', async () => {
    process.stdout.isTTY = true; // the spinner only draws frames on a terminal

    const report = JSON.parse(await stdoutOf('benchmark', '-s', 'wasm', '-i', '2', '-w', '1', '-o', 'json'));

    expect(report).toMatchObject({ suite: 'wasm', iterations: 2 });
    expect(report.results).toHaveLength(1);
  });

  it('text formats keep their heading', async () => {
    expect(await stdoutOf('metrics')).toContain('Performance Metrics (24h)');
    expect(await stdoutOf('benchmark', '-s', 'wasm', '-i', '2', '-w', '1')).toContain('Performance Benchmark');
  });

  it('the notice about duplicate patterns goes to stderr', async () => {
    const project = mkdtempSync(join(tmpdir(), 'performance-machine-output-'));
    try {
      const neuralDir = join(project, '.claude-flow', 'neural');
      const pattern = {
        type: 'action', embedding: [1, 0], content: 'same content',
        confidence: 0.9, usageCount: 1, createdAt: 1, lastUsedAt: 1,
      };
      mkdirSync(neuralDir, { recursive: true });
      writeFileSync(
        join(neuralDir, 'patterns.json'),
        JSON.stringify([{ id: 'a', ...pattern }, { id: 'b', ...pattern }]),
      );
      vi.stubEnv('CLAUDE_FLOW_CWD', project);
      vi.resetModules();
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { initializeIntelligence } = await import('../src/memory/intelligence.js');
      expect(await initializeIntelligence()).toMatchObject({ success: true });

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Deduplicated 1 patterns'));
      expect(log).not.toHaveBeenCalled();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});
