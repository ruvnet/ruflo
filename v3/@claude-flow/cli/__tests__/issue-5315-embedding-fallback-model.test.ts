import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  _resetEmbeddingConfigCache,
  canUseBundledMiniLm,
  EMBEDDINGS_CONFIG_DIR,
  EMBEDDINGS_CONFIG_FILE,
  resolveEmbeddingConfig,
} from '../src/memory/embedding-config.js';

const roots: string[] = [];

function config(model?: string, dimension?: number) {
  const root = mkdtempSync(join(tmpdir(), 'ruflo-5315-'));
  roots.push(root);
  if (model !== undefined) {
    const configDir = join(root, EMBEDDINGS_CONFIG_DIR);
    mkdirSync(configDir);
    writeFileSync(join(configDir, EMBEDDINGS_CONFIG_FILE), JSON.stringify({ model, dimension }));
  }
  return resolveEmbeddingConfig(root);
}

afterEach(() => {
  _resetEmbeddingConfigCache();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('#5315: MiniLM-only fallback compatibility', () => {
  it('does not substitute the bundled model for a custom model of the same dimension', () => {
    const custom = config('Xenova/paraphrase-multilingual-MiniLM-L12-v2', 384);
    expect(custom.source).toBe('config');
    expect(canUseBundledMiniLm(custom)).toBe(false);
  });

  it('accepts the default and an explicitly configured MiniLM alias', () => {
    expect(canUseBundledMiniLm(config())).toBe(true);
    expect(canUseBundledMiniLm(config('all-MiniLM-L6-v2', 384))).toBe(true);
  });

  it('rejects an incompatible dimension even with the default model name', () => {
    expect(canUseBundledMiniLm(config('Xenova/all-MiniLM-L6-v2', 768))).toBe(false);
  });
});
