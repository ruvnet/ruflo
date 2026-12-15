/**
 * SECURITY: the file-writing MCP tools contained `outputPath` to the project,
 * but inside it they could overwrite anything that was not under `.git`:
 * `session_export {outputPath: ".claude/settings.json"}` replaced the settings
 * (deny rules and hooks gone), `"CLAUDE.md"` planted text from an imported
 * session into the instruction file, and `memory_export` overwrote
 * `package.json` or `.mcp.json`.
 *
 * Now containedWritePath refuses agent/tool configuration, instruction files
 * and files that run code, session_export writes .json only, and both exports
 * overwrite only a previous export of their own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/memory/memory-initializer.js', () => ({
  storeEntry: vi.fn(), searchEntries: vi.fn(), getEntry: vi.fn(), deleteEntry: vi.fn(),
  listEntries: vi.fn(async () => ({ success: true, entries: [{ key: 'k', namespace: 'default', content: 'v', tags: [] }], total: 1 })),
  initializeMemoryDatabase: vi.fn(),
  checkMemoryInitialization: vi.fn(async () => ({ initialized: true })),
}));
const { memoryTools } = await import('../src/mcp-tools/memory-tools.js');
const { sessionTools } = await import('../src/mcp-tools/session-tools.js');
const { containedWritePath } = await import('../src/mcp-tools/path-containment.js');

const call = (tools: typeof memoryTools, name: string, input: Record<string, unknown>) =>
  tools.find((t) => t.name === name)!.handler(input) as Promise<Record<string, any>>;

const originalCwd = process.env.CLAUDE_FLOW_CWD;
let project: string;
const SESSION = { sessionId: 'sess-1', name: 'cp', savedAt: '2026-12-16T00:00:00.000Z', stats: { tasks: 0, agents: 0, memoryEntries: 0, totalSize: 0 } };

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'ruflo-protected-'));
  process.env.CLAUDE_FLOW_CWD = project;
  mkdirSync(join(project, '.claude-flow', 'sessions'), { recursive: true });
  writeFileSync(join(project, '.claude-flow', 'sessions', 'sess-1.json'), JSON.stringify(SESSION));
});
afterEach(() => {
  if (originalCwd === undefined) delete process.env.CLAUDE_FLOW_CWD;
  else process.env.CLAUDE_FLOW_CWD = originalCwd;
  rmSync(project, { recursive: true, force: true });
});

const write = (rel: string, content: string) => {
  mkdirSync(join(project, rel, '..'), { recursive: true });
  writeFileSync(join(project, rel), content);
};
const read = (rel: string) => readFileSync(join(project, rel), 'utf8');

describe('containedWritePath', () => {
  it.each([
    '.claude/settings.json', '.claude/settings.local.json', '.claude/helpers/hook-handler.cjs',
    'CLAUDE.md', 'Claude.MD', 'docs/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md',
    '.mcp.json', 'package.json', 'packages/a/package.json', '.npmrc', '.env', '.env.local',
    '.harness/mcp-policy.json', '.github/workflows/ci.yml', '.husky/pre-commit', '.vscode/tasks.json',
    '.codex/config.toml', 'node_modules/x/index.js',
  ])('refuses %s', (rel) => {
    mkdirSync(join(project, rel, '..'), { recursive: true });
    expect(containedWritePath(rel)).toBeNull();
  });

  it.each(['exports.json', 'out/a.json', '.harness/bench.json', '.claude-flow/exports/x.json', 'docs/notes.json'])(
    'still accepts %s', (rel) => {
      mkdirSync(join(project, rel, '..'), { recursive: true });
      expect(containedWritePath(rel)).not.toBeNull();
    });
});

describe('session_export', () => {
  it('refuses an instruction file or a non-.json target', async () => {
    write('CLAUDE.md', '# rules\n');
    for (const outputPath of ['CLAUDE.md', 'notes.txt']) {
      const r = await call(sessionTools, 'session_export', { sessionId: 'sess-1', outputPath });
      expect(r.error, outputPath).toBeTruthy();
    }
    expect(read('CLAUDE.md')).toBe('# rules\n');
  });

  it('overwrites only a previous session export', async () => {
    write('tsconfig.json', '{"compilerOptions":{}}');
    const refused = await call(sessionTools, 'session_export', { sessionId: 'sess-1', outputPath: 'tsconfig.json' });
    expect(refused.error).toMatch(/not a session export/);
    expect(read('tsconfig.json')).toBe('{"compilerOptions":{}}');

    expect((await call(sessionTools, 'session_export', { sessionId: 'sess-1', outputPath: 'backup.json' })).error).toBeUndefined();
    const again = await call(sessionTools, 'session_export', { sessionId: 'sess-1', outputPath: 'backup.json' });
    expect(again.error).toBeUndefined();
    expect(JSON.parse(read('backup.json')).sessionId).toBe('sess-1');
  });
});

describe('memory_export', () => {
  it('refuses package.json and .mcp.json', async () => {
    write('package.json', '{"scripts":{}}');
    write('.mcp.json', '{"mcpServers":{}}');
    for (const outputPath of ['package.json', '.mcp.json']) {
      expect((await call(memoryTools, 'memory_export', { outputPath })).error, outputPath).toBeTruthy();
    }
    expect(read('package.json')).toBe('{"scripts":{}}');
    expect(read('.mcp.json')).toBe('{"mcpServers":{}}');
  });

  it('overwrites only a previous memory export', async () => {
    write('data.json', '{"rows":[1,2,3]}');
    const refused = await call(memoryTools, 'memory_export', { outputPath: 'data.json' });
    expect(refused.error).toMatch(/not a memory export/);
    expect(read('data.json')).toBe('{"rows":[1,2,3]}');

    expect((await call(memoryTools, 'memory_export', { outputPath: 'backup.json' })).error).toBeUndefined();
    expect((await call(memoryTools, 'memory_export', { outputPath: 'backup.json' })).error).toBeUndefined();
    expect(JSON.parse(read('backup.json')).schema).toMatch(/^ruflo-memory-export\//);
  });
});
