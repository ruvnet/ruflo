/**
 * #5347 — @huggingface/transformers cannot import on Intel Macs because
 * onnxruntime-node ships no darwin-x64 binding. The loader must say so
 * instead of quietly serving hash (mock) vectors.
 *
 * We cannot run on an Intel Mac here: platform/arch are passed in, and the
 * loader test feeds it the exact error shape from the issue.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyTransformersImportError, isKnownUnsupportedNativeOnnxPlatform } from '../src/memory/onnx-platform.js';

const ISSUE_ERROR = "Cannot find module '../bin/napi-v6/darwin/x64/onnxruntime_binding.node'";

describe('classifyTransformersImportError', () => {
  it('names the Intel Mac gap without recommending an advisory-flagged package', () => {
    const d = classifyTransformersImportError(new Error(ISSUE_ERROR), 'darwin', 'x64');
    expect(d.kind).toBe('missing-native-binding');
    expect(d.platform).toBe('darwin-x64');
    expect(d.message).toMatch(/Intel Macs \(darwin-x64\)/);
    expect(d.message).toMatch(/mock/);
    expect(d.message).not.toMatch(/@xenova\/transformers@/);
    expect(d.message).toMatch(/#5347/);
    expect(d.message).toContain(ISSUE_ERROR);
  });

  it('names the platform for a missing binding elsewhere', () => {
    const d = classifyTransformersImportError(new Error("Cannot find module 'onnxruntime-node/bin/napi-v6/linux/riscv64/onnxruntime_binding.node'"), 'linux', 'riscv64');
    expect(d.kind).toBe('missing-native-binding');
    expect(d.message).toMatch(/linux-riscv64/);
  });

  it('treats a missing package as not-installed, not a platform problem', () => {
    const d = classifyTransformersImportError(new Error("Cannot find package '@huggingface/transformers' imported from x.js"), 'darwin', 'x64');
    expect(d.kind).toBe('not-installed');
  });

  it('keeps other failures as other', () => {
    expect(classifyTransformersImportError(new Error('boom'), 'linux', 'x64').kind).toBe('other');
  });

  it('flags darwin-x64 only', () => {
    expect(isKnownUnsupportedNativeOnnxPlatform('darwin', 'x64')).toBe(true);
    expect(isKnownUnsupportedNativeOnnxPlatform('darwin', 'arm64')).toBe(false);
    expect(isKnownUnsupportedNativeOnnxPlatform('linux', 'x64')).toBe(false);
  });
});

describe('loader reports the missing binding', () => {
  // The loader reads `.claude-flow/embeddings.json` and the default
  // `.swarm/memory.db` under process.cwd(). Another test leaving either behind
  // in the package directory turns the bundled-MiniLM fallback off and the
  // loader returns mock vectors, so run against an empty directory.
  // The DB path is pinned inside that directory too: left unset, the project
  // root walk goes up from the temp dir, and a `.swarm/memory.db` that another
  // process left in the temp root makes that shared store the one checked.
  let root = '';
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'onnx-5347-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('CLAUDE_FLOW_DB_PATH', join(root, '.swarm', 'memory.db'));
    vi.stubEnv('CLAUDE_FLOW_MEMORY_PATH', undefined);
  });

  // No vi.doUnmock here. Vitest 3 keeps doMock/doUnmock calls in one queue and applies the whole batch with
  // Promise.all, each action as soon as its path resolves, so an unmock queued here could land after the next
  // test's doMock of the same module and load the real package (the intermittent `mock` in CI). Every test
  // below mocks all four modules itself, and resetModules drops the cached copies.
  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('records the import failure and warns on stderr when no fallback package loads', async () => {
    vi.resetModules();
    vi.doMock('@huggingface/transformers', () => { throw new Error(ISSUE_ERROR); });
    vi.doMock('@xenova/transformers', () => { throw new Error("Cannot find package '@xenova/transformers'"); });
    vi.doMock('agentic-flow/reasoningbank', () => { throw new Error('absent'); });
    vi.doMock('ruvector', () => { throw new Error('absent'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const mod = await import('../src/memory/memory-initializer.js');
    const r = await mod.generateLocalEmbedding('hello');
    expect(r.backend).toBe('mock');
    const failure = mod.getLocalEmbeddingFailure();
    expect(failure?.stage).toBe('import');
    expect(failure?.message).toMatch(/onnxruntime-node/);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('embedding model unavailable (import)'))).toBe(true);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('embedding model unavailable'));
  });

  it('stays quiet when a bundled MiniLM fallback loads after the import failure', async () => {
    vi.resetModules();
    vi.doMock('@huggingface/transformers', () => { throw new Error(ISSUE_ERROR); });
    vi.doMock('@xenova/transformers', () => { throw new Error("Cannot find package '@xenova/transformers'"); });
    vi.doMock('agentic-flow/reasoningbank', () => { throw new Error('absent'); });
    // Spies so a failure says which of the four `mock` paths it took: config/import gate (init never called),
    // init or probe threw, or a probe/dimension mismatch.
    const initOnnxEmbedder = vi.fn(async () => {});
    const embed = vi.fn(async () => Array.from({ length: 384 }, (_, i) => (i % 7) + 1));
    vi.doMock('ruvector', () => ({
      initOnnxEmbedder,
      getOptimizedOnnxEmbedder: () => ({ embed }),
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const mod = await import('../src/memory/memory-initializer.js');
    const r = await mod.generateLocalEmbedding('hello');
    const cfgMod = await import('../src/memory/embedding-config.js');
    const cfg = await cfgMod.resolveEffectiveEmbeddingConfig({
      root: process.cwd(),
      dbPaths: [process.env.CLAUDE_FLOW_DB_PATH, join(root, '.swarm', 'agentdb-memory.db')],
    }).catch((e: unknown) => ({ error: String(e) }));
    const diag = {
      backend: r.backend, dimensions: r.dimensions, model: r.model,
      initCalls: initOnnxEmbedder.mock.calls.length, embedCalls: embed.mock.calls.length,
      failure: mod.getLocalEmbeddingFailure(), cfg,
      bundledMiniLmFits: 'model' in cfg ? cfgMod.canUseBundledMiniLm(cfg) : null,
      cwd: process.cwd(), root, dbPath: process.env.CLAUDE_FLOW_DB_PATH,
      warnings: warn.mock.calls.map((c) => String(c[0]).slice(0, 200)),
    };
    expect(initOnnxEmbedder, `#5347 the loader did not reach the mocked ruvector: ${JSON.stringify(diag)}`).toHaveBeenCalled();
    expect(r.backend, `#5347 loader diagnostics: ${JSON.stringify(diag)}`).toBe('onnx');
    expect(mod.getLocalEmbeddingFailure()).toBeNull();
    expect(warn.mock.calls.some((c) => String(c[0]).includes('embedding model unavailable'))).toBe(false);
  });
});
