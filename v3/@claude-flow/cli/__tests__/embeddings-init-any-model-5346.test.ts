import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('../src/memory/memory-initializer.js', () => ({
  generateEmbedding: vi.fn(async () => ({
    embedding: new Array(384).fill(0.1),
    dimensions: 384,
    model: 'mock',
  })),
}));

const { embeddingsTools } = await import('../src/mcp-tools/embeddings-tools.js');
const init = embeddingsTools.find(tool => tool.name === 'embeddings_init')!;

let originalCwd: string;
let workdir: string;

function configPath(): string {
  return join(workdir, '.claude-flow', 'embeddings.json');
}

function readConfig(): Record<string, any> {
  return JSON.parse(readFileSync(configPath(), 'utf-8'));
}

beforeEach(() => {
  originalCwd = process.cwd();
  workdir = mkdtempSync(join(tmpdir(), 'ruflo-embeddings-init-5346-'));
  process.chdir(workdir);
});

afterEach(() => {
  vi.useRealTimers();
  process.chdir(originalCwd);
  rmSync(workdir, { recursive: true, force: true });
});

describe('embeddings_init model and dimension handling (#5346)', () => {
  it('advertises an open model string and positive integer dimension', () => {
    const schema = init.inputSchema.properties!;

    expect(schema.model).toMatchObject({
      type: 'string',
      maxLength: 193,
      default: 'Xenova/all-MiniLM-L6-v2',
    });
    expect(schema.model.enum).toBeUndefined();
    expect(schema.dimension).toMatchObject({ type: 'integer', minimum: 1 });
  });

  it('keeps the default MiniLM model and 384 dimensions unchanged', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T12:34:56.000Z'));
    const result = await init.handler({}) as any;
    const expected = {
      model: 'Xenova/all-MiniLM-L6-v2',
      modelPath: join(process.cwd(), '.claude-flow', 'models'),
      dimension: 384,
      cacheSize: 256,
      hyperbolic: { enabled: true, curvature: -1, epsilon: 1e-15, maxNorm: 0.99999 },
      neural: { enabled: true, driftThreshold: 0.3, decayRate: 0.01 },
      initialized: '2026-12-10T12:34:56.000Z',
    };

    expect(result.success).toBe(true);
    expect(result.config.model).toBe('Xenova/all-MiniLM-L6-v2');
    expect(result.config.dimension).toBe(384);
    expect(readConfig()).toEqual(expected);
    expect(readFileSync(configPath(), 'utf-8')).toBe(JSON.stringify(expected, null, 2));
  });

  it('uses 768 dimensions for the known mpnet preset', async () => {
    const result = await init.handler({ model: 'Xenova/all-mpnet-base-v2' }) as any;

    expect(result.success).toBe(true);
    expect(result.config.dimension).toBe(768);
    expect(readConfig().dimension).toBe(768);
  });

  it('uses 384 dimensions for the multilingual preset', async () => {
    const result = await init.handler({ model: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2' }) as any;

    expect(result.success).toBe(true);
    expect(result.config.dimension).toBe(384);
    expect(readConfig()).toMatchObject({
      model: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
      dimension: 384,
    });
  });

  it('writes an unknown model with an explicit dimension and the full config', async () => {
    const result = await init.handler({ model: 'acme/custom-embed_v2', dimension: 512 }) as any;
    const saved = readConfig();

    expect(result.success).toBe(true);
    expect(saved).toMatchObject({
      model: 'acme/custom-embed_v2',
      dimension: 512,
      hyperbolic: { enabled: true, curvature: -1, epsilon: 1e-15, maxNorm: 0.99999 },
      neural: { enabled: true, driftThreshold: 0.3, decayRate: 0.01 },
    });
  });

  it('refuses an unknown bare model name with an explicit dimension and writes no file', async () => {
    const result = await init.handler({ model: 'custom-embed_v2', dimension: 512 }) as any;

    expect(result).toEqual({
      success: false,
      error: 'Invalid embedding model: model "custom-embed_v2" must use owner/name because it is not a known preset.',
    });
    expect(existsSync(configPath())).toBe(false);
  });

  it('accepts a known preset bare name with 768 dimensions', async () => {
    const result = await init.handler({ model: 'all-mpnet-base-v2' }) as any;

    expect(result.success).toBe(true);
    expect(readConfig()).toMatchObject({ model: 'all-mpnet-base-v2', dimension: 768 });
  });

  it('accepts another owner using a known base name with an explicit dimension', async () => {
    const result = await init.handler({ model: 'myorg/all-MiniLM-L6-v2', dimension: 256 }) as any;

    expect(result.success).toBe(true);
    expect(readConfig()).toMatchObject({ model: 'myorg/all-MiniLM-L6-v2', dimension: 256 });
  });

  it('uses the loose known dimension for another owner without an explicit dimension', async () => {
    const result = await init.handler({ model: 'myorg/all-MiniLM-L6-v2' }) as any;

    expect(result.success).toBe(true);
    expect(readConfig()).toMatchObject({ model: 'myorg/all-MiniLM-L6-v2', dimension: 384 });
  });

  it('refuses an unknown model without dimension and writes no file', async () => {
    const result = await init.handler({ model: 'acme/custom-embed' }) as any;

    expect(result).toEqual({
      success: false,
      error: 'Invalid dimension: dimension is required for model "acme/custom-embed" because ruflo does not know its output size.',
    });
    expect(existsSync(configPath())).toBe(false);
  });

  it('refuses a mismatching dimension for a known model and writes no file', async () => {
    const result = await init.handler({ model: 'Xenova/all-mpnet-base-v2', dimension: 384 }) as any;

    expect(result).toEqual({
      success: false,
      error: 'Invalid dimension: model "Xenova/all-mpnet-base-v2" has a fixed output size of 768.',
    });
    expect(existsSync(configPath())).toBe(false);
  });

  it('refuses a mismatching dimension for a known preset bare name and writes no file', async () => {
    const result = await init.handler({ model: 'all-mpnet-base-v2', dimension: 384 }) as any;

    expect(result).toEqual({
      success: false,
      error: 'Invalid dimension: model "all-mpnet-base-v2" has a fixed output size of 768.',
    });
    expect(existsSync(configPath())).toBe(false);
  });

  it('refuses a mismatching dimension for a case-variant exact preset and writes no file', async () => {
    const result = await init.handler({ model: 'xenova/ALL-MPNET-BASE-V2', dimension: 384 }) as any;

    expect(result).toEqual({
      success: false,
      error: 'Invalid dimension: model "xenova/ALL-MPNET-BASE-V2" has a fixed output size of 768.',
    });
    expect(existsSync(configPath())).toBe(false);
  });

  it('accepts a 70-character owner and 40-character model name', async () => {
    const model = `${'o'.repeat(70)}/${'n'.repeat(40)}`;
    const result = await init.handler({ model, dimension: 256 }) as any;

    expect(result.success).toBe(true);
    expect(readConfig()).toMatchObject({ model, dimension: 256 });
  });

  it('refuses a 97-character model name segment and writes no file', async () => {
    const model = `owner/${'n'.repeat(97)}`;
    const result = await init.handler({ model, dimension: 256 }) as any;

    expect(result).toEqual({
      success: false,
      error: 'Invalid embedding model: model owner and name segments must each be at most 96 characters.',
    });
    expect(existsSync(configPath())).toBe(false);
  });

  it.each(['../x', '/abs', 'a b', '', 'owner\\model', null])('refuses invalid model id %j and writes no file', async (model) => {
    const result = await init.handler({ model, dimension: 384 }) as any;

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Invalid embedding model:/);
    expect(existsSync(configPath())).toBe(false);
  });

  it.each([0, -1, 1.5, '384'])('refuses invalid dimension %j and writes no file', async (dimension) => {
    const result = await init.handler({ model: 'acme/custom-embed', dimension }) as any;

    expect(result).toEqual({
      success: false,
      error: 'Invalid dimension: dimension must be a positive integer.',
    });
    expect(existsSync(configPath())).toBe(false);
  });

  it('still refuses force=false when a config already exists', async () => {
    mkdirSync(join(workdir, '.claude-flow'), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({
      model: 'Xenova/all-MiniLM-L6-v2',
      dimension: 384,
      initialized: '2026-12-10T00:00:00.000Z',
    }));

    const result = await init.handler({ force: false }) as any;

    expect(result.success).toBe(false);
    expect(result.error).toBe('Embeddings already initialized. Use force=true to overwrite.');
    expect(readConfig().initialized).toBe('2026-12-10T00:00:00.000Z');
  });
});
