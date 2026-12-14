import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Command, CommandContext } from '../src/types.js';

let initCommand: Command;
let originalCwd: string;
let workdir: string;
let errors: string[];

beforeAll(async () => {
  const { embeddingsCommand } = await import('../src/commands/embeddings.js');
  const init = embeddingsCommand.subcommands?.find((command) => command.name === 'init');
  if (!init) throw new Error('embeddings init subcommand not found');
  initCommand = init;
});

beforeEach(async () => {
  originalCwd = process.cwd();
  workdir = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-embeddings-dimension-')));
  process.chdir(workdir);
  errors = [];

  const { output } = await import('../src/output.js');
  vi.spyOn(output, 'writeln').mockImplementation(() => {});
  vi.spyOn(output, 'printError').mockImplementation((message: string) => { errors.push(message); });
  vi.spyOn(output, 'printTable').mockImplementation(() => {});
  vi.spyOn(output, 'printBox').mockImplementation(() => {});
  vi.spyOn(output, 'printList').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  rmSync(workdir, { recursive: true, force: true });
});

function context(flags: Record<string, unknown> = {}): CommandContext {
  return {
    args: [],
    flags: { _: [], download: false, ...flags },
    cwd: process.cwd(),
    interactive: false,
  };
}

function configPath(): string {
  return join(workdir, '.claude-flow', 'embeddings.json');
}

function readConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(configPath(), 'utf-8'));
}

describe('embeddings init CLI dimension handling (#5382)', () => {
  it('rejects a bare unknown model even when --dimension is supplied', async () => {
    const result = await initCommand.action!(context({ model: 'my-model', dimension: '512' }));

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(errors).toEqual(['Model "my-model" must use owner/name because it is not a known preset']);
    expect(existsSync(configPath())).toBe(false);
  });

  it.each(['../../x', 'acme/../../x', 'acme/model/extra', '/abs'])(
    'rejects the path-like model id %s before writing anything',
    async (model) => {
      const result = await initCommand.action!(context({ model, dimension: '384' }));

      expect(result).toMatchObject({ success: false, exitCode: 1 });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^Invalid embedding model: /);
      expect(existsSync(join(workdir, '.claude-flow'))).toBe(false);
    },
  );

  it('rejects an unknown model without --dimension and writes no config', async () => {
    const result = await initCommand.action!(context({ model: 'acme/custom-embed' }));

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(errors).toEqual(['--dimension is required for unknown model "acme/custom-embed"']);
    expect(existsSync(configPath())).toBe(false);
  });

  it('records an explicit dimension for an unknown model', async () => {
    const result = await initCommand.action!(context({ model: 'acme/custom-embed', dimension: '768' }));

    expect(result.success).toBe(true);
    expect(readConfig()).toMatchObject({ model: 'acme/custom-embed', dimension: 768 });
  });

  it('accepts a positive safe integer dimension supplied as a number', async () => {
    const result = await initCommand.action!(context({ model: 'acme/custom-embed', dimension: 512 }));

    expect(result.success).toBe(true);
    expect(readConfig()).toMatchObject({ model: 'acme/custom-embed', dimension: 512 });
  });

  it('records 384 dimensions for a known non-mpnet preset', async () => {
    const result = await initCommand.action!(context({ model: 'Xenova/bge-small-en-v1.5' }));

    expect(result.success).toBe(true);
    expect(readConfig().dimension).toBe(384);
  });

  it('keeps the known mpnet preset at 768 dimensions', async () => {
    const result = await initCommand.action!(context({ model: 'all-mpnet-base-v2' }));

    expect(result.success).toBe(true);
    expect(readConfig().dimension).toBe(768);
  });

  it.each(['bge-small-en-v1.5', 'paraphrase-multilingual-MiniLM-L12-v2'])(
    'keeps the bare known preset %s working',
    async (model) => {
      const result = await initCommand.action!(context({ model }));

      expect(result.success).toBe(true);
      expect(readConfig()).toMatchObject({ model, dimension: 384 });
    },
  );

  it('keeps the default preset at 384 dimensions', async () => {
    const result = await initCommand.action!(context());

    expect(result.success).toBe(true);
    expect(readConfig()).toMatchObject({ model: 'all-MiniLM-L6-v2', dimension: 384 });
  });

  it('rejects --dimension when it contradicts a known preset', async () => {
    const result = await initCommand.action!(context({ model: 'all-mpnet-base-v2', dimension: '384' }));

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(errors).toEqual(['Model "all-mpnet-base-v2" has a fixed output dimension of 768']);
    expect(existsSync(configPath())).toBe(false);
  });

  it.each(['1e3', '0x300', ' 768', '0', '-1', '1.5', 'abc'])('rejects invalid --dimension %s', async (dimension) => {
    const result = await initCommand.action!(context({ model: 'acme/custom-embed', dimension }));

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(errors).toEqual(['Dimension must be a positive integer']);
    expect(existsSync(configPath())).toBe(false);
  });
});
