/**
 * #5346: `embeddings_init` only accepted the two bundled model presets, and
 * guessed the output dimension from the model name (`model.includes('mpnet')
 * ? 768 : 384`) — wrong for any other model (e.g. a 768-dim multilingual
 * model whose name doesn't contain "mpnet" would silently get 384).
 *
 * Fix: accept any model id, require an explicit `dimension` for anything
 * outside the known presets (rather than guessing), and keep the known
 * presets working without `dimension` for backward compatibility.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('#5346 embeddings_init accepts arbitrary models', () => {
  let originalCwd: string;
  let workdir: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    workdir = mkdtempSync(join(tmpdir(), 'ruflo-emb-arbitrary-5346-'));
    process.chdir(workdir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(workdir, { recursive: true, force: true });
  });

  it('still defaults to the bundled MiniLM preset at 384 dimensions', async () => {
    const { embeddingsTools } = await import('../src/mcp-tools/embeddings-tools.js');
    const tool = embeddingsTools.find((t) => t.name === 'embeddings_init')!;
    const result: any = await tool.handler({ force: true });
    expect(result.success).toBe(true);
    expect(result.config.model).toBe('Xenova/all-MiniLM-L6-v2');
    expect(result.config.dimension).toBe(384);
  });

  it('still infers 768 dimensions for the bundled mpnet preset without an explicit dimension', async () => {
    const { embeddingsTools } = await import('../src/mcp-tools/embeddings-tools.js');
    const tool = embeddingsTools.find((t) => t.name === 'embeddings_init')!;
    const result: any = await tool.handler({ model: 'Xenova/all-mpnet-base-v2', force: true });
    expect(result.success).toBe(true);
    expect(result.config.dimension).toBe(768);
  });

  it('accepts an arbitrary multilingual model when dimension is given explicitly', async () => {
    const { embeddingsTools } = await import('../src/mcp-tools/embeddings-tools.js');
    const tool = embeddingsTools.find((t) => t.name === 'embeddings_init')!;
    const result: any = await tool.handler({
      model: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
      dimension: 384,
      force: true,
    });
    expect(result.success).toBe(true);
    expect(result.config.model).toBe('Xenova/paraphrase-multilingual-MiniLM-L12-v2');
    expect(result.config.dimension).toBe(384);
  });

  it('rejects an unknown model with no explicit dimension instead of guessing wrong', async () => {
    const { embeddingsTools } = await import('../src/mcp-tools/embeddings-tools.js');
    const tool = embeddingsTools.find((t) => t.name === 'embeddings_init')!;
    const result: any = await tool.handler({
      model: 'Xenova/LaBSE',
      force: true,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/dimension/i);
  });
});
