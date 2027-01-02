/**
 * `hive-mind init`, `memory`, `optimize-memory` and `shutdown` reported success when
 * the tool refused them, and `task` crashed then. With `--format json`, `init` and
 * `optimize-memory` printed text before the document and `shutdown` printed no
 * document at all.
 *
 * Runs the real parser, actions, tools and output formatter on a hive in a
 * temporary folder, and captures stdout and stderr.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/memory/memory-bridge.js', () => ({ bridgeStoreEntry: vi.fn() }));
vi.mock('../src/mcp-client.js', async () => {
  const { hiveMindTools } = await import('../src/mcp-tools/hive-mind-tools.js');
  const { taskTools } = await import('../src/mcp-tools/task-tools.js');
  return {
    MCPClientError: class extends Error {},
    callMCPTool: async (name: string, input: Record<string, unknown>) =>
      [...hiveMindTools, ...taskTools].find(tool => tool.name === name)!.handler(input),
  };
});

import { resolveTargetCommand } from '../src/command-resolution.js';
import { hiveMindCommand } from '../src/commands/hive-mind.js';
import { CommandParser } from '../src/parser.js';

let cwd: string;
/** What the hive and its tasks have on disk. */
const stored = () => ['hive-mind/state.json', 'tasks/store.json'].map((file) => {
  const path = join(cwd, '.claude-flow', file);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
});

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'ruflo-hive-commands-'));
  vi.stubEnv('CLAUDE_FLOW_CWD', cwd);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

/** Runs `hive-mind <argv>` without a terminal and returns everything it wrote. */
async function run(...argv: string[]) {
  const parser = new CommandParser();
  parser.registerCommand(hiveMindCommand);
  const { command, flags, positional } = parser.parse(['hive-mind', ...argv]);
  const { target, args } = resolveTargetCommand(hiveMindCommand, command, positional);

  const written = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr'] as const) {
    vi.spyOn(process[stream], 'write').mockImplementation((chunk) => {
      written[stream] += String(chunk);
      return true;
    });
  }
  const result = await target.action!({ args, flags, cwd, interactive: false });
  vi.mocked(process.stdout.write).mockRestore();
  vi.mocked(process.stderr.write).mockRestore();
  return { ...written, result };
}

describe('a refused hive-mind command fails', () => {
  it.each([
    { name: 'init with too many agents', argv: ['init', '--max-agents', '5000'], hive: false, error: 'maxAgents must be an integer between 1 and 1000', failed: 'Failed to initialize' },
    { name: 'init with an unknown memory backend', argv: ['init', '--memory-backend', 'redis'], hive: true, error: 'memoryBackend must be one of', failed: 'Failed to initialize' },
    { name: 'task with a description that is too long', argv: ['task', '-d', 'x'.repeat(10_001)], hive: true, error: 'description exceeds 10000 characters' },
    { name: 'memory set with a space in the key', argv: ['memory', '-a', 'set', '-k', 'my key', '-v', '1'], hive: true, error: 'key contains invalid characters' },
    { name: 'memory get with a space in the key', argv: ['memory', '-a', 'get', '-k', 'my key'], hive: true, error: 'key contains invalid characters' },
    { name: 'memory delete with a space in the key', argv: ['memory', '-a', 'delete', '-k', 'my key'], hive: true, error: 'key contains invalid characters' },
    { name: 'optimize-memory without a hive', argv: ['optimize-memory'], hive: false, error: 'Hive-mind not initialized', failed: 'Optimization failed' },
    { name: 'shutdown with an open proposal', argv: ['shutdown'], hive: true, error: '1 pending consensus items', failed: 'Shutdown failed' },
  ])('$name', async ({ argv, hive, error, failed = '' }) => {
    if (hive) {
      await run('init');
      await run('consensus', '-a', 'propose', '-t', 'design', '--value', 'jwt');
    }
    const before = stored();

    const text = await run(...argv);
    expect(text.result).toMatchObject({ success: false, exitCode: 1 });
    expect(text.stderr).toContain(error);
    expect(text.stdout).toContain(failed);
    expect(text.stdout).not.toMatch(/\[OK\]|initialized|optimized|submitted|not found|complete/i);

    const json = await run(...argv, '--format', 'json');
    expect(json.result).toMatchObject({ success: false, exitCode: 1 });
    expect(JSON.parse(json.stdout)).toMatchObject({ error: expect.stringContaining(error) });

    expect(stored()).toEqual(before);
  });
});

describe('a hive-mind command that works', () => {
  it.each([
    { argv: ['init', '-m', '20'], document: { success: true, config: { maxAgents: 20 } }, text: 'Hive Mind initialized' },
    { argv: ['task', '-d', 'Build it'], document: { type: 'hive-mind', status: 'pending' }, text: 'Task submitted to hive' },
    { argv: ['memory', '-a', 'set', '-k', 'a', '-v', '1'], document: { key: 'a', success: true }, text: 'Set a in shared memory' },
    { argv: ['memory', '-a', 'get', '-k', 'a'], document: { key: 'a', exists: false }, text: 'Key not found' },
    { argv: ['memory', '-a', 'delete', '-k', 'a'], document: { key: 'a', deleted: false }, text: 'Key a did not exist' },
    { argv: ['memory'], document: { keys: [], count: 0 }, text: 'Shared Memory (0 keys)' },
    { argv: ['optimize-memory'], document: { removed: 0 }, text: 'Memory optimized' },
    { argv: ['shutdown'], document: { success: true, workersTerminated: 0 }, text: 'Hive mind shutdown complete\n\n  - Agents terminated: 0\n  - Consensus items cleared: 0\n  - Shared memory: cleared' },
  ])('$argv', async ({ argv, document, text }) => {
    await run('init');
    const plain = await run(...argv);
    expect(plain.result).toMatchObject({ success: true });
    expect(plain.stdout).toContain(text);
    expect(plain.stdout).not.toContain('undefined');

    await run('init');
    const json = await run(...argv, '--format', 'json');
    expect(json.result).toMatchObject({ success: true });
    expect(json.stdout).toMatch(/^\{/);
    expect(JSON.parse(json.stdout)).toMatchObject(document);
  });
});

it('shutdown without a running hive says so and is no failure', async () => {
  for (const before of [[], ['init', 'shutdown']]) {
    for (const command of before) await run(command);

    const text = await run('shutdown');
    expect(text.result).toMatchObject({ success: true });
    expect(text.stderr).toContain('Hive-mind not initialized or already shut down');
    expect(text.stdout.trim()).toBe('');

    const json = await run('shutdown', '--format', 'json');
    expect(json.result).toMatchObject({ success: true });
    expect(JSON.parse(json.stdout)).toMatchObject({ success: false, initialized: false });
  }
});
