/**
 * #5671: memory_import_claude must not store a Claude Code note that holds a key or token. The note is skipped, the result names the file and
 * the rules that matched, and the value never appears in the result. Fake credentials are assembled at runtime so no literal sits in the repo.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const layer = vi.hoisted(() => ({
  storeEntry: vi.fn(async (_options: { key: string; value: string }): Promise<{ success: boolean; id: string }> => ({ success: true, id: 'stored' })),
}));

vi.mock('../src/memory/memory-initializer.js', () => ({
  storeEntry: layer.storeEntry,
  searchEntries: vi.fn(),
  listEntries: vi.fn(),
  getEntry: vi.fn(),
  deleteEntry: vi.fn(),
  checkMemoryInitialization: vi.fn(async () => ({ initialized: true })),
  initializeMemoryDatabase: vi.fn(async () => ({ success: true })),
  generateEmbedding: vi.fn(async () => ({ backend: 'mock' })),
}));

vi.mock('../src/mcp-tools/validate-input.js', () => ({
  validateIdentifier: () => ({ valid: true }),
}));

const { memoryTools } = await import('../src/mcp-tools/memory-tools.js');
const { secretNamesIn } = await import('../src/mcp-tools/secret-screen.js');
const importer = memoryTools.find((tool) => tool.name === 'memory_import_claude')!;

const AWS = 'AKIA' + 'MADEUPVALUE12345';
const GITHUB = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const PRIVATE_KEY = '-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----';

type ImportResult = {
  success: boolean;
  imported: number;
  skipped: number;
  skippedSecrets?: Array<{ file: string; rules: string[] }>;
};

let home: string;
let memoryDir: string;
let originalHome: string | undefined;

beforeEach(() => {
  originalHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), 'ruflo-claude-import-secrets-'));
  process.env.HOME = home;
  memoryDir = join(home, '.claude', 'projects', '-test-project', 'memory');
  mkdirSync(memoryDir, { recursive: true });
  layer.storeEntry.mockClear();
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});

const note = (file: string, contents: string) => writeFileSync(join(memoryDir, file), contents);
const run = async () => (await importer.handler({ projectPath: '/test/project' })) as ImportResult;

describe('#5671 memory_import_claude screens notes for secrets', () => {
  it('skips a note with a key, names the file and rule, and still imports the clean note beside it', async () => {
    note('key.md', `The lab access key is ${AWS}.`);
    note('clean.md', 'Deploy the service after the health check passes.');

    const result = await run();

    expect(result).toMatchObject({ success: true, imported: 1, skipped: 0 });
    expect(result.skippedSecrets).toEqual([{ file: join(memoryDir, 'key.md'), rules: ['aws access key'] }]);
    expect(layer.storeEntry).toHaveBeenCalledTimes(1);
    expect(layer.storeEntry.mock.calls[0][0].value).toBe('Deploy the service after the health check passes.');
    expect(JSON.stringify(result)).not.toContain(AWS);
  });

  it('stores nothing from a flagged note with several sections, even when only one section holds the secret', async () => {
    note('sections.md', `---\nname: tokens\n---\n## Safe part\nNothing to see in this section at all.\n## Setup\nUse ${GITHUB} for the bot.\n`);

    const result = await run();

    expect(result.imported).toBe(0);
    expect(result.skippedSecrets?.[0].rules).toEqual(['github token']);
    expect(layer.storeEntry).not.toHaveBeenCalled();
  });

  it('catches a secret in the frontmatter name and in a heading, which become entry keys', async () => {
    note('in-name.md', `---\nname: deploy ${AWS}\n---\nA note body that is long enough to be stored.`);
    note('in-heading.md', `## Key ${GITHUB}\nA note body that is long enough to be stored.`);

    const result = await run();

    expect(result.imported).toBe(0);
    expect(result.skippedSecrets?.map((s) => s.file).sort()).toEqual([join(memoryDir, 'in-heading.md'), join(memoryDir, 'in-name.md')]);
    expect(layer.storeEntry).not.toHaveBeenCalled();
  });

  it('catches a private key block', async () => {
    note('pem.md', `Keep this safe:\n${PRIVATE_KEY}\n`);

    const result = await run();

    expect(result.skippedSecrets?.[0].rules).toEqual(['private key']);
    expect(JSON.stringify(result)).not.toContain('MIIEow');
  });

  it('keeps notes that only name a token variable or a secret-manager reference', async () => {
    note('refs.md', 'Publish with NPM_TOKEN from Secret Manager: --set-secrets=NPM_TOKEN=npm-token:latest. The token expires yearly.');

    const result = await run();

    expect(result).toMatchObject({ success: true, imported: 1 });
    expect(result.skippedSecrets).toBeUndefined();
  });
});

describe('#5671 secretNamesIn', () => {
  it('finds a secret past the first screening window of a long note', () => {
    const long = 'ordinary text. '.repeat(20_000) + AWS;
    expect(long.length).toBeGreaterThan(200_000);
    expect(secretNamesIn(long)).toEqual(['aws access key']);
  });

  it('passes a long clean note', () => {
    expect(secretNamesIn('ordinary text. '.repeat(20_000))).toEqual([]);
  });
});
