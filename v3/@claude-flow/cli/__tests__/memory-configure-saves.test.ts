/**
 * `memory configure` printed "Memory configuration updated" and wrote
 * nothing. It now saves what was asked for to the project config, says
 * which settings the memory store does not read, and never writes defaults
 * the user did not ask for (a default path would relocate the store).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const printed = vi.hoisted(() => ({ warn: [] as string[], error: [] as string[], success: [] as string[] }));
vi.mock('../src/output.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/output.js')>();
  const output = new Proxy(real.output, {
    get(target, prop, receiver) {
      if (prop === 'printWarning') return (m: string) => { printed.warn.push(m); };
      if (prop === 'printError') return (m: string) => { printed.error.push(m); };
      if (prop === 'printSuccess') return (m: string) => { printed.success.push(m); };
      if (prop === 'writeln' || prop === 'printInfo' || prop === 'printTable' || prop === 'printJson') return () => {};
      return Reflect.get(target, prop, receiver);
    },
  });
  return { ...real, output };
});

import { memoryCommand } from '../src/commands/memory.js';
import { CommandParser } from '../src/parser.js';
import { resolveMemoryRoot } from '../src/memory/memory-root.js';

let dir: string;
const configFile = () => path.join(dir, 'claude-flow.config.json');
const readConfig = () => JSON.parse(fs.readFileSync(configFile(), 'utf-8'));

async function configure(flags: Record<string, unknown>) {
  const cmd = memoryCommand.subcommands!.find(c => c.name === 'configure')!;
  return cmd.action!({ args: [], flags: { _: [], ...flags }, cwd: dir, interactive: false } as any);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-configure-'));
  vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', '');
  printed.warn.length = 0; printed.error.length = 0; printed.success.length = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('ruflo memory configure', () => {
  it('saves --path where the memory store reads it, and nothing else', async () => {
    const result = await configure({ path: 'data/mem' });
    expect(result.success).toBe(true);
    expect(readConfig()).toEqual({ memory: { persistPath: 'data/mem' } });
    expect(resolveMemoryRoot(dir)).toBe(path.resolve(dir, 'data/mem'));
  });

  it('keeps the rest of an existing config and warns that --backend is not applied', async () => {
    fs.writeFileSync(configFile(), JSON.stringify({ swarm: { maxAgents: 4 }, memory: { persistPath: 'keep/here' } }));
    const result = await configure({ backend: 'agentdb' });
    expect(result.success).toBe(true);
    expect(readConfig()).toEqual({ swarm: { maxAgents: 4 }, memory: { persistPath: 'keep/here', backend: 'agentdb' } });
    expect(printed.warn.join('\n')).toContain('is stored but not read');
  });

  it('does not report success for settings nothing reads, and writes nothing for them', async () => {
    const result = await configure({ cacheSize: 512, hnswM: 32, hnswEf: 100 });
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(fs.existsSync(configFile())).toBe(false);
    expect(printed.success).toEqual([]);
    expect(printed.error.join('\n')).toMatch(/cache-size.*hnsw-m.*hnsw-ef/s);
  });

  it('leaves an unreadable config file as it is', async () => {
    fs.writeFileSync(configFile(), '{ "memory": ');
    const result = await configure({ path: 'data/mem' });
    expect(result.success).toBe(false);
    expect(fs.readFileSync(configFile(), 'utf-8')).toBe('{ "memory": ');
  });

  it('says that entries already stored stay at the old location', async () => {
    fs.mkdirSync(path.join(dir, '.swarm'));
    fs.writeFileSync(path.join(dir, '.swarm', 'memory.db'), 'x');
    const result = await configure({ path: 'data/mem' });
    expect(result.success).toBe(true);
    expect(printed.warn.join('\n')).toContain(path.join(dir, '.swarm', 'memory.db'));
  });

  it('changes nothing when no setting is given', async () => {
    const result = await configure({});
    expect(result.success).toBe(true);
    expect(fs.existsSync(configFile())).toBe(false);
    expect(printed.success).toEqual([]);
  });

  it('does not fill in HNSW values the user did not pass', () => {
    const parser = new CommandParser();
    parser.registerCommand(memoryCommand);
    const parsed = parser.parse(['memory', 'configure', '--path', 'data/mem']);
    expect(parsed.flags.hnswM ?? parsed.flags['hnsw-m']).toBeUndefined();
    expect(parsed.flags.hnswEf ?? parsed.flags['hnsw-ef']).toBeUndefined();
  });
});
