import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/output.js', () => ({ output: new Proxy({}, {
  get: (_target, name) => name === 'writeln' ? () => {} : (value: unknown) => value,
}) }));
import { migrateCommand } from '../src/commands/migrate.js';
import { CommandParser } from '../src/parser.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'migrate-rollback-'));
  for (const [id, version] of [['v2-older', 'older'], ['v2-latest', 'latest']]) {
    mkdirSync(join(root, '.claude-flow', 'backup', id), { recursive: true });
    writeFileSync(join(root, '.claude-flow', 'backup', id, 'claude-flow.config.json'), `{"from":"${version}"}\n`);
  }
  writeFileSync(join(root, '.claude-flow', 'migration-state.json'), JSON.stringify({
    backupPath: join(root, '.claude-flow', 'backup', 'v2-latest'),
  }));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function rollback(argv: string[]) {
  const parser = new CommandParser();
  parser.registerCommand(migrateCommand);
  const { flags } = parser.parse(['migrate', 'rollback', ...argv]);
  const subcommand = migrateCommand.subcommands!.find((command) => command.name === 'rollback')!;
  return subcommand.action!({ args: [], flags, cwd: root, interactive: false });
}

it('restores the backup named by --backup-id', async () => {
  const result = await rollback(['--backup-id', 'v2-older', '--force']);
  expect(result?.success).toBe(true);
  expect(readFileSync(join(root, 'claude-flow.config.json'), 'utf-8')).toBe('{"from":"older"}\n');
});

it('restores the recorded backup without --backup-id', async () => {
  const result = await rollback(['--force']);
  expect(result?.success).toBe(true);
  expect(readFileSync(join(root, 'claude-flow.config.json'), 'utf-8')).toBe('{"from":"latest"}\n');
});

it('refuses a backup ID that is not a folder name', async () => {
  const result = await rollback(['--backup-id', '../outside', '--force']);
  expect(result?.success).toBe(false);
});
