import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../src/update/index.js', () => ({
  runStartupUpdateCheck: async () => ({ checked: false, updatesAvailable: [], updatesApplied: [] }),
}));
vi.mock('../src/services/policy-runtime.js', () => ({
  autoMigratePolicyStateIfNeeded: async () => ({ migrated: false }),
}));
vi.mock('../src/init/helper-refresh.js', () => ({
  autoRefreshHelpersIfStale: async () => ({}),
}));
vi.mock('../src/config/proven-config-refresh.js', () => ({
  autoAdoptProvenConfigIfStale: async () => ({ adopted: false }),
}));
vi.mock('../src/config/harness-feedback-applier.js', () => ({
  applyChampion: () => ({ applied: false }),
}));
vi.mock('../src/services/daemon-autostart.js', () => ({
  ensureDaemonRunning: () => ({ started: false }),
}));

import { CLI } from '../src/index.js';
import { CommandParser } from '../src/parser.js';
import { findUnknownSubcommand, resolveTargetCommand } from '../src/command-resolution.js';
import { hooksCommand, loadAllCommands } from '../src/commands/index.js';
import { securityCommand } from '../src/commands/security.js';
import type { Command } from '../src/types.js';

function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (const char of command.trim()) {
    if (escaped) {
      word += char;
      escaped = false;
    } else if (char === '\\' && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      if (word) words.push(word);
      word = '';
    } else {
      word += char;
    }
  }
  if (word) words.push(word);
  return words;
}

function collectExamples(command: Command): Array<{ owner: string; command: string }> {
  const own = (command.examples ?? []).map((example) => ({ owner: command.name, command: example.command }));
  return [...own, ...(command.subcommands ?? []).flatMap(collectExamples)];
}

describe('unknown subcommands (#5186)', () => {
  let root: string;
  let cwd: string;
  let originalCwd: string;
  let originalHome: string | undefined;
  let originalAutostart: string | undefined;
  let stdout: string[];
  let stderr: string[];
  let exitMock: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ruflo-unknown-subcommand-'));
    cwd = join(root, 'cwd');
    const home = join(root, 'home');
    mkdirSync(cwd);
    mkdirSync(home);
    originalCwd = process.cwd();
    originalHome = process.env.HOME;
    originalAutostart = process.env.RUFLO_DAEMON_AUTOSTART;
    process.chdir(cwd);
    process.env.HOME = home;
    process.env.RUFLO_DAEMON_AUTOSTART = '0';
    stdout = [];
    stderr = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((value: string | Uint8Array) => {
      stdout.push(String(value));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((value: string | Uint8Array) => {
      stderr.push(String(value));
      return true;
    });
    exitMock = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${code}`);
    });
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalAutostart === undefined) delete process.env.RUFLO_DAEMON_AUTOSTART;
    else process.env.RUFLO_DAEMON_AUTOSTART = originalAutostart;
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    { label: 'top-level parent', args: ['memory', 'serach'], path: 'memory', word: 'serach', suggestion: 'Did you mean' },
    { label: 'nested parent', args: ['hooks', 'transfer', 'frobnicate'], path: 'hooks transfer', word: 'frobnicate', suggestion: undefined },
    { label: 'nested parent after a flag', args: ['hooks', 'transfer', '--format', 'json', 'store', 'frobnicate'], path: 'hooks transfer store', word: 'frobnicate', suggestion: undefined },
    { label: 'working parent', args: ['init', 'frobnicate'], path: 'init', word: 'frobnicate', suggestion: undefined },
    { label: 'pair parent', args: ['pair', 'strat', 'tdd'], path: 'pair', word: 'strat', suggestion: 'Did you mean' },
  ])('rejects an unknown word under a $label', async ({ label, args, path, word, suggestion }) => {
    await expect(new CLI({ interactive: false }).run(args)).rejects.toThrow('process.exit: 1');
    const text = [...stdout, ...stderr].join('');
    expect(text).toContain(`Unknown subcommand: ${path} ${word}`);
    if (suggestion) {
      expect(text).toContain(suggestion);
      expect(text).toContain(word === 'strat' ? 'start' : 'search');
    }
    if (label === 'nested parent') expect(text).not.toContain('claude-flow --help');
    expect(text).toContain(`Run "ruflo ${path} --help"`);
    expect(exitMock).toHaveBeenCalledWith(1);
    if (args[0] === 'init') expect(readdirSync(cwd)).toEqual([]);
  });

  it.each([
    { label: 'bare parent', args: ['memory'] },
    { label: 'parent long help', args: ['memory', '--help'] },
    { label: 'parent short help', args: ['memory', '-h'] },
    { label: 'real subcommand after a flag', args: ['hooks', 'transfer', '--format', 'json', 'store'] },
    { label: 'route positional task', args: ['route', 'some task'] },
    { label: 'pair legacy start mode', args: ['pair', '--start', 'tdd'] },
  ])('does not reject the $label', async ({ args }) => {
    await new CLI({ interactive: false }).run(args);
    expect([...stdout, ...stderr].join('')).not.toContain('Unknown subcommand:');
    expect(exitMock).not.toHaveBeenCalledWith(1);
  });

  it('keeps the typed aliases when resolution uses positional words', async () => {
    const child: Command = {
      name: 'child', aliases: ['c'], description: 'child',
      subcommands: [{ name: 'valid', description: 'valid' }],
    };
    const rootCommand: Command = {
      name: 'root-5186', aliases: ['r'], description: 'root', subcommands: [child],
    };
    const cli = new CLI({ interactive: false });
    const parser = (cli as unknown as { parser: CommandParser }).parser;
    parser.registerCommand(rootCommand);
    vi.spyOn(parser, 'parse').mockReturnValue({
      command: ['r'], flags: { _: [] }, positional: ['c', 'frobnicate'], raw: ['r', 'c', 'frobnicate'],
    });

    await expect(cli.run(['r', 'c', 'frobnicate'])).rejects.toThrow('process.exit: 1');
    const text = [...stdout, ...stderr].join('');
    expect(text).toContain('Unknown subcommand: r c frobnicate');
    expect(text).toContain('Run "ruflo r c --help"');
  });

  it('does not reject a real nested subcommand alias', async () => {
    const transfer = hooksCommand.subcommands!.find((command) => command.name === 'transfer')!;
    const store = transfer.subcommands!.find((command) => command.name === 'store')!;
    const list = store.subcommands!.find((command) => command.aliases?.includes('ls'))!;
    const originalAction = list.action;
    const action = vi.fn(async () => ({ success: true }));
    list.action = action;

    try {
      await new CLI({ interactive: false }).run(['hooks', 'transfer', 'store', 'ls']);
    } finally {
      list.action = originalAction;
    }

    expect(action).toHaveBeenCalledOnce();
    expect([...stdout, ...stderr].join('')).not.toContain('Unknown subcommand:');
  });

  it('accepts every registered command example', async () => {
    const commands = await loadAllCommands();
    const parser = new CommandParser({ allowUnknownFlags: true });
    for (const command of commands) parser.registerCommand(command);
    for (const command of commands) parser.registerCommand({ ...command, aliases: undefined });
    const names = new Set(commands.flatMap((command) => [command.name, ...(command.aliases ?? [])]));
    const examples = commands.flatMap(collectExamples);

    expect(examples.length).toBeGreaterThan(500);
    for (const example of examples) {
      let words = shellWords(example.command).filter((word) => word !== '$');
      if (words[0] === 'npx' || words[0] === 'node') words = words.slice(2);
      else if (/(?:^|\/)(?:ruflo|claude-flow)(?:@[^/]*)?$/.test(words[0] ?? '')) words = words.slice(1);
      const rootIndex = words.findIndex((word) => names.has(word));
      expect(rootIndex, `${example.owner}: ${example.command}`).toBeGreaterThanOrEqual(0);
      const parsed = parser.parse(words.slice(rootIndex));
      const rootCommand = parser.getCommand(parsed.command[0]);
      expect(rootCommand, `${example.owner}: ${example.command}`).toBeDefined();
      const resolved = resolveTargetCommand(rootCommand!, parsed.command, parsed.positional);
      expect(
        findUnknownSubcommand(resolved.target, resolved.args, Boolean(parsed.flags.start)),
        `${example.owner}: ${example.command}`,
      ).toBeUndefined();
    }
  });

  it('accepts every CLI command in the security audit script', async () => {
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
    const scriptPath = join(repoRoot, '.agents/skills/security-audit/scripts/security-scan.sh');
    const commandLines = readFileSync(scriptPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.includes('@claude-flow/cli '));

    expect(commandLines.length, scriptPath).toBeGreaterThanOrEqual(6);

    const parser = new CommandParser({ allowUnknownFlags: true });
    parser.registerCommand(securityCommand);

    for (const line of commandLines) {
      const words = shellWords(line);
      const cliIndex = words.indexOf('@claude-flow/cli');
      expect(cliIndex, line).toBeGreaterThanOrEqual(0);
      const parsed = parser.parse(words.slice(cliIndex + 1));
      const rootCommand = parser.getCommand(parsed.command[0]);
      expect(rootCommand, line).toBeDefined();
      const resolved = resolveTargetCommand(rootCommand!, parsed.command, parsed.positional);
      expect(findUnknownSubcommand(resolved.target, resolved.args, Boolean(parsed.flags.start)), line).toBeUndefined();
    }
  });
});
