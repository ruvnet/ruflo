/**
 * Utility tests for @claude-flow/embeddings
 * Lightweight tests that don't require the embedding service
 */

import { describe, it, expect } from 'vitest';

// Import only lightweight utilities
import {
  chunkText,
  estimateTokens,
  reconstructFromChunks,
} from '../src/chunking.js';

import {
  l2Normalize,
  l1Normalize,
  minMaxNormalize,
  zScoreNormalize,
  normalize,
  l2Norm,
  isNormalized,
} from '../src/normalization.js';

import {
  euclideanToPoincare,
  poincareToEuclidean,
  hyperbolicDistance,
  mobiusAdd,
  isInPoincareBall,
  batchEuclideanToPoincare,
} from '../src/hyperbolic.js';

// =============================================================================
// Chunking Tests
// =============================================================================

describe('Document Chunking', () => {
  const longText = `
    This is the first sentence. This is the second sentence.
    This is the third sentence with more content.
    And here is the fourth sentence to make it longer.
    Finally, the fifth sentence concludes this paragraph.
  `.trim();

  it('chunks text into multiple parts', () => {
    const result = chunkText(longText, { maxChunkSize: 100 });
    expect(result.totalChunks).toBeGreaterThan(1);
  });

  it('respects max chunk size', () => {
    const result = chunkText(longText, { maxChunkSize: 50, strategy: 'character' });
    for (const chunk of result.chunks) {
      expect(chunk.length).toBeLessThanOrEqual(50);
    }
  });

  it('includes overlap between chunks', () => {
    const result = chunkText(longText, { maxChunkSize: 100, overlap: 20, strategy: 'character' });
    expect(result.chunks.length).toBeGreaterThan(1);
  });

  it('stops character chunking once a chunk reaches the end of the text', () => {
    const chunksOf = (text: string, overlap: number) =>
      chunkText(text, { maxChunkSize: 4, overlap, strategy: 'character' }).chunks.map(c => c.text);

    expect(chunksOf('abcdef', 2)).toEqual(['abcd', 'cdef']);
    expect(chunksOf('abcdefg', 2)).toEqual(['abcd', 'cdef', 'efg']);
    expect(chunksOf('abc', 2)).toEqual(['abc']);
    expect(chunksOf('abcdef', 0)).toEqual(['abcd', 'ef']);
  });

  it('does not repeat text between sentence chunks when overlap is 0', () => {
    const result = chunkText(longText, { maxChunkSize: 60, overlap: 0, minChunkSize: 1, strategy: 'sentence' });
    expect(result.chunks.map(c => c.text).join(' ')).toBe(longText.replace(/\s+/g, ' '));
  });

  it('estimates tokens correctly', () => {
    const text = 'Hello world';
    const tokens = estimateTokens(text);
    expect(tokens).toBe(Math.ceil(text.length / 4));
  });

  it('returns original text for short input', () => {
    const result = chunkText('Short text', { maxChunkSize: 100 });
    expect(result.totalChunks).toBe(1);
    expect(result.chunks[0].text).toBe('Short text');
  });

  it('sentence strategy keeps sentences intact', () => {
    const result = chunkText(longText, { maxChunkSize: 200, strategy: 'sentence' });
    for (const chunk of result.chunks) {
      const trimmed = chunk.text.trim();
      if (trimmed.length > 0) {
        expect(trimmed.endsWith('.') || trimmed.endsWith('!') || trimmed.endsWith('?') || chunk === result.chunks[result.chunks.length - 1]).toBe(true);
      }
    }
  });

  describe('sentence longer than maxChunkSize (#5498)', () => {
    const config = { maxChunkSize: 512, overlap: 50 };
    // 1003 chars with no sentence boundary
    const overlong = 'word '.repeat(200) + 'end';
    const sentenceOf = (letter: string, length: number) =>
      letter.toUpperCase() + letter.repeat(length - 2) + '.';
    const spans = (chunks: { index: number; startPos: number; endPos: number }[]) =>
      chunks.map(c => [c.index, c.startPos, c.endPos]);

    it('splits a single overlong sentence the way the character strategy does', () => {
      const result = chunkText(overlong, { ...config, strategy: 'sentence' });

      expect(spans(result.chunks)).toEqual([[0, 0, 512], [1, 462, 974], [2, 924, 1003]]);
      expect(result.totalChunks).toBe(3);
      for (const chunk of result.chunks) {
        expect(chunk.text).toBe(overlong.slice(chunk.startPos, chunk.endPos));
        expect(chunk.length).toBe(chunk.text.length);
        expect(chunk.tokenCount).toBe(Math.ceil(chunk.text.length / 4));
      }
      expect(result.chunks).toEqual(chunkText(overlong, { ...config, strategy: 'character' }).chunks);
    });

    it('splits an overlong sentence between normal sentences', () => {
      const first = sentenceOf('a', 120);
      const long = sentenceOf('x', 1003);
      const third = sentenceOf('b', 120);
      const fourth = sentenceOf('c', 120);
      const text = [first, long, third, fourth].join(' ');
      const result = chunkText(text, { ...config, strategy: 'sentence' });

      expect(spans(result.chunks)).toEqual([
        [0, 0, 121],
        [1, 121, 633],
        [2, 583, 1095],
        [3, 1045, 1124],
        [4, 1125, 1366],
      ]);
      expect(result.chunks[0].text).toBe(first);
      for (const chunk of result.chunks.slice(1, 4)) {
        expect(chunk.text).toBe(text.slice(chunk.startPos, chunk.endPos));
        expect(chunk.length).toBe(chunk.text.length);
        expect(chunk.tokenCount).toBe(Math.ceil(chunk.text.length / 4));
      }
      expect(result.chunks[4].text).toBe(`${third} ${fourth}`);
    });

    it('splits text without sentence boundaries', () => {
      const cjk = '日本語の文章です。'.repeat(100); // 900 chars
      const result = chunkText(cjk, { ...config, strategy: 'sentence' });

      expect(spans(result.chunks)).toEqual([[0, 0, 512], [1, 462, 900]]);
      for (const chunk of result.chunks) {
        expect(chunk.text).toBe(cjk.slice(chunk.startPos, chunk.endPos));
      }
    });

    it('splits an overlong sentence in the token strategy', () => {
      // token limits are converted to characters (x4) before sentence chunking
      const tokens = chunkText(overlong, { strategy: 'token', maxChunkSize: 64, overlap: 8, minChunkSize: 10 });
      expect(spans(tokens.chunks)).toEqual([[0, 0, 256], [1, 224, 480], [2, 448, 704], [3, 672, 928], [4, 896, 1003]]);
    });

    it('splits an overlong paragraph', () => {
      const text = `Intro paragraph.\n\n${overlong}`;
      const result = chunkText(text, { ...config, strategy: 'paragraph' });

      expect(spans(result.chunks)).toEqual([[0, 0, 18], [1, 18, 530], [2, 480, 992], [3, 942, 1021]]);
      expect(result.chunks[0].text).toBe('Intro paragraph.');
      for (const chunk of result.chunks.slice(1)) {
        expect(chunk.text).toBe(text.slice(chunk.startPos, chunk.endPos));
        expect(chunk.length).toBeLessThanOrEqual(512);
      }
    });

    it('leaves text made of sentences within the limit unchanged', () => {
      const sentences = ['a', 'b', 'c', 'd', 'e', 'f'].map(letter => sentenceOf(letter, 150));
      const text = sentences.join(' ');
      const result = chunkText(text, { maxChunkSize: 400, overlap: 50, strategy: 'sentence' });

      expect(result.chunks).toEqual([
        { text: `${sentences[0]} ${sentences[1]}`, index: 0, startPos: 0, endPos: 302, length: 301, tokenCount: 76 },
        { text: `${sentences[1].slice(-50)} ${sentences[2]} ${sentences[3]}`, index: 1, startPos: 252, endPos: 604, length: 352, tokenCount: 88 },
        { text: `${sentences[3].slice(-50)} ${sentences[4]} ${sentences[5]}`, index: 2, startPos: 554, endPos: 905, length: 352, tokenCount: 88 },
      ]);

      const short = chunkText('One short sentence. Another short one.', { ...config, strategy: 'sentence' });
      expect(short.chunks).toEqual([
        { text: 'One short sentence. Another short one.', index: 0, startPos: 0, endPos: 38, length: 38, tokenCount: 10 },
      ]);
    });
  });
});

// =============================================================================
// Normalization Tests
// =============================================================================

describe('Normalization', () => {
  const vec = new Float32Array([3, 4, 0]);
  const vec2 = new Float32Array([1, 2, 3, 4, 5]);

  it('L2 normalize creates unit vector', () => {
    const normalized = l2Normalize(vec);
    const norm = l2Norm(normalized);
    expect(norm).toBeCloseTo(1, 5);
  });

  it('L2 normalize: [3,4,0] -> [0.6, 0.8, 0]', () => {
    const normalized = l2Normalize(vec);
    expect(normalized[0]).toBeCloseTo(0.6, 5);
    expect(normalized[1]).toBeCloseTo(0.8, 5);
    expect(normalized[2]).toBeCloseTo(0, 5);
  });

  it('L1 normalize: sum of absolute values = 1', () => {
    const normalized = l1Normalize(vec2);
    const sum = Array.from(normalized).reduce((a, b) => a + Math.abs(b), 0);
    expect(sum).toBeCloseTo(1, 5);
  });

  it('minMax normalize: values in [0, 1]', () => {
    const normalized = minMaxNormalize(vec2);
    for (const v of normalized) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  it('zScore normalize: mean ≈ 0, std ≈ 1', () => {
    const normalized = zScoreNormalize(vec2);
    const mean = Array.from(normalized).reduce((a, b) => a + b, 0) / normalized.length;
    expect(mean).toBeCloseTo(0, 5);
  });

  it('isNormalized detects normalized vectors', () => {
    const normalized = l2Normalize(vec);
    expect(isNormalized(normalized)).toBe(true);
    expect(isNormalized(vec)).toBe(false);
  });

  it('normalize with type option', () => {
    const l2 = normalize(vec, { type: 'l2' });
    expect(l2Norm(l2)).toBeCloseTo(1, 5);

    const l1 = normalize(vec, { type: 'l1' });
    const l1Sum = Array.from(l1).reduce((a, b) => a + Math.abs(b), 0);
    expect(l1Sum).toBeCloseTo(1, 5);
  });
});

// =============================================================================
// Hyperbolic Embeddings Tests
// =============================================================================

describe('Hyperbolic Embeddings', () => {
  const eucVec = new Float32Array([0.5, 0.3, 0.2]);
  const origin = new Float32Array([0, 0, 0]);

  it('euclideanToPoincare: origin maps to origin', () => {
    const poincare = euclideanToPoincare(origin);
    expect(Array.from(poincare).every(v => Math.abs(v) < 1e-10)).toBe(true);
  });

  it('euclideanToPoincare: result stays in ball', () => {
    const poincare = euclideanToPoincare(eucVec);
    expect(isInPoincareBall(poincare)).toBe(true);
  });

  it('poincareToEuclidean: round trip', () => {
    const poincare = euclideanToPoincare(eucVec);
    const back = poincareToEuclidean(poincare);
    for (let i = 0; i < eucVec.length; i++) {
      expect(back[i]).toBeCloseTo(eucVec[i], 4);
    }
  });

  it('hyperbolicDistance: self = 0', () => {
    const p = euclideanToPoincare(new Float32Array([0.1, 0.1, 0.1]));
    expect(hyperbolicDistance(p, p)).toBeCloseTo(0, 5);
  });

  it('hyperbolicDistance: symmetry', () => {
    const a = euclideanToPoincare(new Float32Array([0.1, 0.2, 0.1]));
    const b = euclideanToPoincare(new Float32Array([0.3, 0.1, 0.2]));
    expect(hyperbolicDistance(a, b)).toBeCloseTo(hyperbolicDistance(b, a), 5);
  });

  it('mobiusAdd: identity element', () => {
    const p = euclideanToPoincare(new Float32Array([0.2, 0.1, 0.1]));
    const result = mobiusAdd(p, origin);
    for (let i = 0; i < p.length; i++) {
      expect(result[i]).toBeCloseTo(p[i], 5);
    }
  });

  it('isInPoincareBall: points inside', () => {
    expect(isInPoincareBall(new Float32Array([0.5, 0.3, 0.2]))).toBe(true);
    expect(isInPoincareBall(new Float32Array([0.9, 0.9, 0.9]))).toBe(false);
  });

  it('batchEuclideanToPoincare: converts multiple', () => {
    const vecs = [
      new Float32Array([0.1, 0.1]),
      new Float32Array([0.2, 0.2]),
      new Float32Array([0.3, 0.3]),
    ];
    const results = batchEuclideanToPoincare(vecs);
    expect(results.length).toBe(3);
    for (const r of results) {
      expect(isInPoincareBall(r)).toBe(true);
    }
  });
});
