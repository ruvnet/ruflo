/**
 * Regression for #5412 — `memory_bridge_status` reported `embeddingBackend:
 * "onnx"` even when agentic-flow's ReasoningBank had silently fallen back to
 * hash vectors internally (no throw — it just returns a hash-based
 * Float32Array and logs "Falling back to hash-based embeddings (not
 * semantic)"). `loadLocalEmbeddingChain()` registers
 * `reasoningBank.computeEmbedding` as the model whenever the transformers.js
 * branches are unavailable, and `generateLocalEmbedding()` labelled ANY
 * output of a registered function model `backend: 'onnx'`, regardless of
 * what that function actually produced.
 *
 * Fix: `reasoningBankBackend()` (new, exported) reads agentic-flow's own
 * `isSemanticEmbedding()` export to report which backend produced the LAST
 * call; the reasoningBank registration sets `backendOf: () =>
 * reasoningBankBackend(reasoningBank)`, and `generateLocalEmbedding()` reports
 * `state.backendOf?.() ?? 'onnx'` instead of a hardcoded `'onnx'`.
 *
 * `reasoningBankBackend()` is tested directly, with no mocking at all: a
 * plain object literal stands in for whatever shape `agentic-flow`'s real or
 * future exports take. This sidesteps a real, separate limitation in this
 * package's test setup — `vitest.config.ts`'s `externalize-optional-deps`
 * Vite plugin marks every `agentic-flow*` specifier `external: true`, which
 * breaks `vi.mock()`'s interception of the dynamic `import('agentic-flow/
 * reasoningbank')` in `loadLocalEmbeddingChain()` outright (confirmed by
 * hand: every existing test touching that import mocks `computeEmbedding:
 * undefined`, which is indistinguishable from the import having silently
 * failed and returned `null` — so no test in this suite has ever actually
 * exercised "reasoningBank successfully produced a value"). Extracting the
 * new decision into its own exported function keeps this regression test
 * fast and reliable instead of fighting that infrastructure gap.
 *
 * The surrounding wiring (no reasoningBank available at all → fall through
 * to the hash fallback, `backend: 'mock'`) is already exercised end-to-end by
 * `adr-454-memory-initializer-retry.test.ts`, which does successfully mock
 * `agentic-flow/reasoningbank` — but only ever with `computeEmbedding:
 * undefined`, i.e. "absent", never "present but degraded". That gap is
 * exactly what this file closes at the unit level.
 */
import { describe, expect, it } from 'vitest';
import { reasoningBankBackend } from '../src/memory/memory-initializer.js';

describe('#5412 reasoningBankBackend()', () => {
  it('reports "onnx" when agentic-flow is serving a real (semantic) embedding', () => {
    const reasoningBank = { isSemanticEmbedding: () => true };
    expect(reasoningBankBackend(reasoningBank)).toBe('onnx');
  });

  it('reports "mock", not "onnx", once agentic-flow has fallen back to hash vectors', () => {
    // This is the bug: before the fix, nothing checked this at all and the
    // caller always hardcoded 'onnx' regardless.
    const reasoningBank = { isSemanticEmbedding: () => false };
    expect(reasoningBankBackend(reasoningBank)).toBe('mock');
  });

  it('is read fresh each call, so it can flip from "mock" to "onnx" across calls on the same process', () => {
    let semantic = false;
    const reasoningBank = { isSemanticEmbedding: () => semantic };

    expect(reasoningBankBackend(reasoningBank)).toBe('mock');
    semantic = true;
    expect(reasoningBankBackend(reasoningBank)).toBe('onnx');
  });

  it('defaults to "onnx" (prior behavior) when isSemanticEmbedding isn\'t exported at all (older agentic-flow)', () => {
    expect(reasoningBankBackend({})).toBe('onnx');
  });
});
