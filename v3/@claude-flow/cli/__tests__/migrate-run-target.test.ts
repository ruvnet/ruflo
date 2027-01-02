import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/output.js', () => ({ output: new Proxy({}, {
  get: (_target, name) => name === 'writeln' ? () => {} : (value: unknown) => value,
}) }));
import { migrateCommand } from '../src/commands/migrate.js';
import { CommandParser } from '../src/parser.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'migrate-run-target-'));
  writeFileSync(join(root, 'claude-flow.config.json'), '{"version":"2"}\n');
  mkdirSync(join(root, 'data', 'memory'), { recursive: true });
  writeFileSync(join(root, 'data', 'memory', 'store.json'), '{}\n');
  mkdirSync(join(root, 'data', 'sessions'), { recursive: true });
  writeFileSync(join(root, 'data', 'sessions', 'session-1.json'), '{}\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function run(argv: string[]) {
  const parser = new CommandParser();
  parser.registerCommand(migrateCommand);
  const { flags } = parser.parse(['migrate', 'run', ...argv]);
  const command = migrateCommand.subcommands!.find((c) => c.name === 'run')!;
  return command.action!({ args: [], flags, cwd: root, interactive: false });
}
const migratedConfig = () => existsSync(join(root, '.claude-flow', 'config.json'));
const migratedSessions = () => existsSync(join(root, '.claude-flow', 'sessions'));

describe('migrate run --target', () => {
  it.each([[[]], [['--target', 'all']]])('%j migrates everything', async (argv) => {
    const result = await run(argv);
    expect(result).toMatchObject({ success: true, data: { migrated: ['config', 'memory', 'sessions'] } });
    expect(migratedConfig()).toBe(true);
    expect(migratedSessions()).toBe(true);
  });

  it.each(['config', 'memory'])('--target %s migrates only that component', async (target) => {
    const result = await run(['-t', target]);
    expect(result).toMatchObject({ success: true, data: { migrated: [target] } });
    expect(migratedConfig()).toBe(target === 'config');
    expect(migratedSessions()).toBe(false);
  });

  it.each(['agents', 'hooks', 'workflows', 'embeddings'])(
    '--target %s fails without writing anything',
    async (target) => {
      const result = await run(['--target', target]);
      expect(result).toMatchObject({ success: false, exitCode: 1 });
      expect(existsSync(join(root, '.claude-flow'))).toBe(false);
    },
  );
});
