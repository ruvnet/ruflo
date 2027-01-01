/**
 * `hooks <command> --format json` printed headings and spinner lines to stdout
 * before the document: `metrics`, `intelligence`, `pretrain`, `build-agents`,
 * `transfer from-project`, and the `coverage-*` commands when a coverage report
 * exists. `hooks route` did the same with a notice from the semantic router,
 * which the stdio MCP server also wrote between its JSON-RPC messages.
 *
 * Runs the real parser, the real actions and the real output formatter, and
 * captures stdout and stderr. Only the MCP calls and the pattern store are mocked.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/mcp-client.js', () => ({
  callMCPTool: vi.fn(),
  MCPClientError: class extends Error {},
}));
vi.mock('../src/memory/intelligence.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/memory/intelligence.js')>()),
  initializeIntelligence: vi.fn(async () => ({ success: true })),
}));

import { hooksCommand } from '../src/commands/hooks.js';
import { callMCPTool } from '../src/mcp-client.js';
import { hooksTools, resetSemanticRouterForTests } from '../src/mcp-tools/hooks-tools.js';
import { CommandParser } from '../src/parser.js';
import type { Command, CommandContext } from '../src/types.js';

const MCP_RESULTS: Record<string, unknown> = {
  hooks_metrics: { patterns: { total: 3 } },
  hooks_intelligence: { mode: 'balanced', training: { attempted: true, trained: true, patternsDistilled: 2 } },
  hooks_pretrain: { statistics: { filesAnalyzed: 4 } },
  'hooks_build-agents': {
    agents: [{ type: 'coder', configFile: 'coder.yaml', capabilities: [], optimizations: [] }],
    stats: { configsGenerated: 1, patternsApplied: 0, optimizationsIncluded: 0 },
  },
  hooks_transfer: { success: true, transferred: { total: 5, byType: {} } },
  progress_check: { progress: 40 },
  progress_summary: { summary: 'on track' },
  progress_sync: { progress: 40, persisted: true },
};

const cwd = process.cwd();
const { isTTY } = process.stdout;
let project: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'hooks-json-output-'));
  mkdirSync(join(project, 'coverage'));
  writeFileSync(join(project, 'coverage', 'lcov.info'), 'SF:src/auth.ts\nLF:10\nLH:1\nend_of_record\n');
  process.chdir(project);
  process.stdout.isTTY = true; // spinners only draw frames on a terminal
  vi.stubEnv('CLAUDE_FLOW_CWD', project);
  vi.useFakeTimers({ toFake: ['setTimeout'] }); // pretrain waits 800 ms per step
  vi.mocked(callMCPTool).mockReset().mockImplementation(async (name) => MCP_RESULTS[name]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.stdout.isTTY = isTTY;
  process.chdir(cwd);
  rmSync(project, { recursive: true, force: true });
});

/** Runs `hooks <path> <argv>` and returns everything it wrote. */
async function run(path: string, ...argv: string[]) {
  const names = path.split(' ');
  const parser = new CommandParser();
  parser.registerCommand(hooksCommand);
  const { flags } = parser.parse(['hooks', ...names, ...argv]);
  const command = names.reduce<Command>((parent, name) => parent.subcommands!.find(c => c.name === name)!, hooksCommand);

  const written = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr'] as const) {
    vi.spyOn(process[stream], 'write').mockImplementation((chunk) => {
      written[stream] += String(chunk);
      return true;
    });
  }
  // vitest replaces the console, so console.log does not reach the spies above.
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});

  const running = command.action!({ args: [], flags, cwd: project, interactive: false } as unknown as CommandContext);
  await vi.runAllTimersAsync();
  const result = await running;
  expect(log).not.toHaveBeenCalled();
  vi.mocked(process.stdout.write).mockRestore();
  vi.mocked(process.stderr.write).mockRestore();
  return { ...written, result };
}

describe('hooks --format json', () => {
  it.each([
    ['metrics', [], { patterns: { total: 3 } }],
    ['intelligence', [], { mode: 'balanced' }],
    ['pretrain', ['--no-with-embeddings'], { stats: { filesAnalyzed: 4 } }],
    ['build-agents', [], { agents: [{ type: 'coder' }] }],
    ['transfer from-project', ['-s', '../other'], { transferred: { total: 5 } }],
    ['coverage-route', ['-t', 'fix auth'], { source: 'coverage/lcov.info' }],
    ['coverage-suggest', ['-p', 'src'], { source: 'coverage/lcov.info' }],
    ['coverage-gaps', [], { source: 'coverage/lcov.info' }],
    ['progress', [], { progress: 40 }],
    ['progress', ['--summary'], { summary: 'on track' }],
    ['progress', ['--sync'], { persisted: true }],
  ])('%s %j writes one JSON document to stdout', async (path, argv, expected) => {
    const { stdout, result } = await run(path, ...argv, '--format', 'json');

    expect(JSON.parse(stdout)).toMatchObject(expected);
    expect(stdout).not.toContain('\x1b'); // no spinner control bytes
    expect(result?.success).toBe(true);
  });

  it('intelligence --train reports the distilled patterns on stderr', async () => {
    const { stdout, stderr } = await run('intelligence', '--train', '--format', 'json');

    expect(JSON.parse(stdout)).toMatchObject({ mode: 'balanced', lastTrainingMs: 0 });
    expect(stderr).toContain('distilled 2 patterns');
  });

  it('a transfer without patterns still writes its result', async () => {
    const failed = { success: false, message: 'No patterns found in source project', transferred: 0 };
    vi.mocked(callMCPTool).mockResolvedValue(failed);

    const { stdout, result } = await run('transfer from-project', '-s', '../other', '--format', 'json');

    expect(JSON.parse(stdout)).toEqual(failed);
    expect(result).toMatchObject({ success: false, exitCode: 1 });
  });

  it.each([
    ['metrics', [], 'no backend'],
    ['pretrain', ['--no-with-embeddings'], 'no backend'],
    ['build-agents', [], 'no backend'],
    ['transfer from-project', ['-s', '../other'], 'no backend'],
    ['coverage-route', ['-t', 'fix auth'], 'No coverage data found'],
    ['coverage-suggest', ['-p', 'src'], 'No coverage data found'],
    ['coverage-gaps', [], 'No coverage data found'],
  ])('%s %j writes an error to stderr only', async (path, argv, message) => {
    rmSync(join(project, 'coverage'), { recursive: true });
    vi.mocked(callMCPTool).mockRejectedValue(new Error('no backend'));

    const { stdout, stderr, result } = await run(path, ...argv, '--format', 'json');

    expect(stdout).toBe('');
    expect(stderr).toContain(message);
    expect(result).toMatchObject({ success: false, exitCode: 1 });
  });
});

describe('hooks text output', () => {
  it.each([
    ['metrics', [], 'Learning Metrics Dashboard (24h)'],
    ['intelligence', [], 'RuVector Intelligence System'],
    ['intelligence', ['--train'], 'Training cycle completed — distilled 2 patterns'],
    ['pretrain', ['--no-with-embeddings'], 'Pretraining Intelligence'],
    ['pretrain', ['--no-with-embeddings'], 'Pretraining completed'],
    ['build-agents', [], 'Generated 1 agent configs'],
    ['transfer from-project', ['-s', '../other'], 'Transferred 5 patterns'],
    ['coverage-gaps', [], 'Coverage data loaded from coverage/lcov.info'],
  ])('%s %j still prints "%s" on stdout', async (path, argv, line) => {
    expect((await run(path, ...argv)).stdout).toContain(line);
  });
});

it.each(['0', '1'])('the semantic router keeps its notice off stdout (native router disabled: %s)', async (disabled) => {
  vi.stubEnv('CLAUDE_FLOW_DISABLE_NATIVE_ROUTER', disabled);
  resetSemanticRouterForTests();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});

  await hooksTools.find(tool => tool.name === 'hooks_route')!.handler({ task: 'fix the login bug' });

  expect(error).toHaveBeenCalledWith(expect.stringContaining('Semantic router initialized'));
  expect(log).not.toHaveBeenCalled();
});
