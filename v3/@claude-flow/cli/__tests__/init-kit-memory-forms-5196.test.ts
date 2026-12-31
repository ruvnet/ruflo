import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/mcp-client.js', () => ({ callMCPTool: vi.fn(), MCPClientError: class extends Error {} }));
vi.mock('../src/output.js', () => ({
  output: new Proxy({}, { get: () => (value: unknown) => value }),
}));
vi.mock('../src/commands/memory-distill.js', () => ({
  distillCommand: { name: 'distill', description: 'Distill memory' },
}));
vi.mock('../src/commands/memory-backup.js', () => ({
  backupCommand: { name: 'backup', description: 'Back up memory' },
}));
vi.mock('../src/memory/memory-initializer.js', () => ({ resolveDbPath: (path: string) => path }));

import { memoryCommand } from '../src/commands/memory.js';
import { extractInvocations, loadCommandTree, resolveCommand } from '../../../../scripts/audit-skill-cli-commands.mjs';

const kitDir = fileURLToPath(new URL('../.claude/commands', import.meta.url));

const globalOptions = [
  { name: 'help', short: 'h', type: 'boolean' },
  { name: 'version', short: 'V', type: 'boolean' },
  { name: 'verbose', short: 'v', type: 'boolean' },
  { name: 'quiet', short: 'Q', type: 'boolean' },
  { name: 'config', short: 'c', type: 'string' },
  { name: 'format', type: 'string' },
  { name: 'no-color', type: 'boolean' },
  { name: 'interactive', short: 'i', type: 'boolean' },
] as const; // CommandParser keeps these private in src/parser.ts.

function readMarkdownFiles(dir: string): Array<{ path: string; lines: string[] }> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return readMarkdownFiles(path);
    if (!entry.isFile() || !entry.name.endsWith('.md')) return [];
    return [{ path, lines: readFileSync(path, 'utf8').split(/\r?\n/) }];
  });
}

function bareMemoryInvocations(markdown: string) {
  // Inline code spans, with or without a `./claude-flow` / `claude-flow` / `ruflo` prefix
  // (extractInvocations only sees prefixed invocations at the start of a line).
  return [...markdown.matchAll(/`(?:(?:\.\/)?claude-flow\s+|ruflo\s+)?memory\s+([a-z][a-z0-9-]*)[^`]*`/g)].map((match) => ({
    command: 'memory',
    subcommand: match[1],
    line: markdown.slice(0, match.index).split('\n').length,
  }));
}

function flagsOnLine(line: string): string[] {
  const memoryIndex = line.search(/\bmemory\b/);
  if (memoryIndex === -1) return [];
  const tail = line.slice(memoryIndex);
  const inlineEnd = tail.indexOf('`');
  const invocation = (inlineEnd === -1 ? tail : tail.slice(0, inlineEnd))
    .replace(/(['"])(?:\\.|(?!\1).)*\1/g, '');
  return [...invocation.matchAll(/(^|[\s\[])(--?[a-z][a-z0-9-]*)\b/g)]
    .map((match) => match[2]);
}

function commandNamed(name: string) {
  return memoryCommand.subcommands?.find(
    (command) => command.name === name || command.aliases?.includes(name),
  );
}

describe('init command kit memory forms', () => {
  it('uses registered memory subcommands with declared flags and required options', async () => {
    expect(existsSync(kitDir), `command kit not found: ${kitDir}`).toBe(true);
    const files = readMarkdownFiles(kitDir);
    expect(files.length, `expected at least 20 Markdown files under ${kitDir}`).toBeGreaterThanOrEqual(20);
    const tree = await loadCommandTree();

    const offenders: string[] = [];
    let invocationCount = 0;
    for (const file of files) {
      const markdown = file.lines.join('\n');
      const invocations = [
        ...extractInvocations(markdown.replace(/\.\/claude-flow/g, 'claude-flow')),
        ...bareMemoryInvocations(markdown),
      ];
      for (const invocation of invocations) {
        if (resolveCommand(tree, invocation.command) !== 'memory') continue;

        const line = file.lines[invocation.line - 1];
        const subcommands = tree.get('memory')?.subcommands;
        const subcommandName = invocation.subcommand;
        const resolvedSubcommand = subcommandName && subcommands
          ? (subcommands.has(subcommandName)
            ? subcommandName
            : [...subcommands].find(([, aliases]) => aliases.includes(subcommandName))?.[0])
          : null;
        const location = `${relative(kitDir, file.path)}:${invocation.line}`;

        invocationCount++;
        if (!resolvedSubcommand) {
          offenders.push(`${location}: unknown memory subcommand "${subcommandName}" in ${line.trim()}`);
          continue;
        }

        const command = commandNamed(resolvedSubcommand);
        if (!command) {
          offenders.push(`${location}: memory ${resolvedSubcommand} is missing from memoryCommand`);
          continue;
        }

        const options = command.options ?? [];
        const flags = flagsOnLine(line);
        for (const flag of flags) {
          const declared = flag.startsWith('--')
            ? options.find((option) => option.name === flag.slice(2))
            : options.find((option) => option.short === flag.slice(1));
          const global = flag.startsWith('--')
            ? globalOptions.find((option) => option.name === flag.slice(2))
            : globalOptions.find((option) => option.short === flag.slice(1));
          const negated = flag.startsWith('--no-')
            ? options.find((option) => option.name === flag.slice(5) && option.type === 'boolean')
              ?? globalOptions.find((option) => option.name === flag.slice(5) && option.type === 'boolean')
            : undefined;
          if (!declared && !global && !negated) {
            offenders.push(`${location}: memory ${command.name} does not declare ${flag} in ${line.trim()}`);
          }
        }

        for (const option of options.filter((candidate) => candidate.required)) {
          const present = flags.includes(`--${option.name}`)
            || (option.short !== undefined && flags.includes(`-${option.short}`));
          if (!present) {
            offenders.push(`${location}: memory ${command.name} requires --${option.name} in ${line.trim()}`);
          }
        }
      }
    }

    expect(invocationCount, `expected memory invocations under ${kitDir}`).toBeGreaterThan(0);
    expect(offenders, `invalid memory invocations:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('matches the memory command contracts used by the kit', () => {
    const option = (command: string, name: string) => commandNamed(command)?.options?.find(
      (candidate) => candidate.name === name,
    );
    const verbs = new Set(memoryCommand.subcommands?.flatMap(
      (command) => [command.name, ...(command.aliases ?? [])],
    ));

    expect(option('store', 'key')?.required).toBe(true);
    expect(option('export', 'output')?.required).toBe(true);
    expect(option('import', 'input')?.required).toBe(true);
    expect(option('cleanup', 'days')).toBeUndefined();
    expect(option('cleanup', 'older-than')).toBeDefined();
    const cleanupAgeSelectors = readMarkdownFiles(kitDir).flatMap((file) => file.lines.flatMap(
      (line, index) => /\bmemory\s+cleanup\b/.test(line) && /--days\b/.test(line)
        ? [`${relative(kitDir, file.path)}:${index + 1}: ${line}`]
        : [],
    ));
    expect(
      cleanupAgeSelectors,
      `memory cleanup uses unsupported --days selectors:\n${cleanupAgeSelectors.join('\n')}`,
    ).toEqual([]);
    expect(option('stats', 'namespace')).toBeUndefined();
    expect(option('list', 'namespace')).toBeDefined();
    expect(verbs.has('usage')).toBe(false);
  });
});
