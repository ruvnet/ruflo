/**
 * #5315 (item 5): a hand-written minimal `.claude-flow/embeddings.json`
 * (just `model`/`dimension`, the shape memory/embedding-config.ts reads) has
 * no `neural` key at all. `embeddings_status` read `config.neural.ruvector`
 * and `config.neural.enabled` unconditionally and crashed with
 * "Cannot read properties of undefined (reading 'ruvector')" — the config's
 * own `neural` object was missing, not just its `ruvector` sub-field.
 * `embeddings_generate`'s `config.hyperbolic.enabled` read has the same gap.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const fail = () => {
  throw new Error('unavailable in test');
};

describe('#5315 embeddings tools tolerate a minimal hand-written config', () => {
  const prevBridge = process.env.CLAUDE_FLOW_DISABLE_BRIDGE;
  let originalCwd: string;
  let workdir: string;

  beforeEach(async () => {
    process.env.CLAUDE_FLOW_DISABLE_BRIDGE = '1';
    vi.resetModules();
    vi.doMock('@huggingface/transformers', fail);
    vi.doMock('@xenova/transformers', fail);
    vi.doMock('ruvector', fail);
    vi.doMock('agentic-flow', fail);
    vi.doMock('agentic-flow/reasoningbank', fail);

    originalCwd = process.cwd();
    workdir = mkdtempSync(join(tmpdir(), 'ruflo-emb-minimal-5315-'));
    process.chdir(workdir);

    // The exact minimal shape reported in #5315: no `neural`, no `hyperbolic`.
    mkdirSync(join(workdir, '.claude-flow'), { recursive: true });
    writeFileSync(
      join(workdir, '.claude-flow', 'embeddings.json'),
      JSON.stringify({ model: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2', dimension: 384 }),
    );
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(workdir, { recursive: true, force: true });
    vi.resetModules();
    vi.doUnmock('@huggingface/transformers');
    vi.doUnmock('@xenova/transformers');
    vi.doUnmock('ruvector');
    vi.doUnmock('agentic-flow');
    vi.doUnmock('agentic-flow/reasoningbank');
    if (prevBridge === undefined) delete process.env.CLAUDE_FLOW_DISABLE_BRIDGE;
    else process.env.CLAUDE_FLOW_DISABLE_BRIDGE = prevBridge;
  });

  it('embeddings_status does not throw when `neural` is absent from the config file', async () => {
    const { embeddingsTools } = await import('../src/mcp-tools/embeddings-tools.js');
    const status = embeddingsTools.find(tool => tool.name === 'embeddings_status')!;

    // Pre-fix: this threw "Cannot read properties of undefined (reading 'ruvector')"
    // because `config.neural` itself was undefined, not just `.ruvector`.
    const result = await status.handler({}) as { success: boolean; initialized: boolean; config: { neural: { enabled: boolean } } };

    expect(result.success).toBe(true);
    expect(result.initialized).toBe(true);
    expect(result.config.neural.enabled).toBe(false);
  });

  it('embeddings_generate does not throw when `hyperbolic` is absent from the config file', async () => {
    const { embeddingsTools } = await import('../src/mcp-tools/embeddings-tools.js');
    const generate = embeddingsTools.find(tool => tool.name === 'embeddings_generate')!;

    // Pre-fix: `config.hyperbolic.enabled` would throw the same class of
    // error the moment a hyperbolic request forced that read.
    const result = await generate.handler({ text: 'hello world', hyperbolic: true }) as { success: boolean; metadata: { geometry: string } };

    expect(result.success).toBe(true);
    // hyperbolic.enabled defaults to false, so the request falls back to euclidean.
    expect(result.metadata.geometry).toBe('euclidean');
  });
});
