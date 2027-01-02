/**
 * Regression guard for #5349 — when no real embedding model loads, memory
 * silently degrades to the mock backend. Every other doctor check still
 * passes (the store exists, rows have content, stored vectors cover the
 * corpus), so a bare `doctor --component memory` reported a healthy system
 * while semantic search was running on hash vectors.
 *
 * Fix: a new `checkEmbeddingBackend` doctor check probes the live embedder
 * (the same probe `embeddings_status` uses) and warns — never fails — while
 * the backend is mock, naming the configured model and why it did not load.
 * It lives in the `--component memory` suite only: the probe can attempt a
 * model load, so it is network-bound like the provenance check.
 *
 * The warn/pass cases drive the check directly with an injected probe, so
 * they never depend on module-mock interception of the lazy
 * memory-initializer import (which does not hold in every environment) and
 * no model is ever loaded. The JSON case drives `doctorCommand.action()` —
 * the same entry point a real `doctor --component memory --json` uses.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { probeEmbeddingBackend } = vi.hoisted(() => ({ probeEmbeddingBackend: vi.fn() }));

// Partial mock: the real memory-initializer, with only the backend probe
// stubbed. Every other lazy import inside the doctor checks keeps its real
// implementation. This keeps the action-level JSON run below from loading
// a real model where the mock does intercept.
vi.mock('../src/memory/memory-initializer.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, probeEmbeddingBackend };
});

import { checkEmbeddingBackend, doctorCommand } from '../src/commands/doctor.js';
import { _resetMemoryRootCache } from '../src/memory/memory-initializer.js';

const ORIGINAL_CWD = process.cwd();
let workdir: string;

describe('doctor --component memory embedding backend (#5349)', () => {
  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), 'doctor-5349-'));
    process.chdir(workdir);
    _resetMemoryRootCache();
    probeEmbeddingBackend.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.chdir(ORIGINAL_CWD);
    _resetMemoryRootCache();
    try {
      rmSync(workdir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('warns (never fails) when the probe reports the mock backend, naming the configured model', async () => {
    const check = await checkEmbeddingBackend(async () => ({
      backend: 'mock' as const,
      configuredModel: 'Xenova/all-MiniLM-L6-v2',
      model: 'hash-fallback',
      reason: 'no real embedding model could be loaded (no ONNX backend importable)',
    }));

    expect(check.name).toBe('Memory Embedding Backend');
    expect(check.status).toBe('warn');
    expect(check.message).toContain('Xenova/all-MiniLM-L6-v2');
    expect(check.message).toMatch(/not semantically meaningful/i);
    expect(check.fix).toBeDefined();
    // A mock backend is degraded recall, not a broken store.
    expect(check.status).not.toBe('fail');
  });

  it('passes when the probe reports a real backend', async () => {
    const check = await checkEmbeddingBackend(async () => ({
      backend: 'onnx' as const,
      configuredModel: 'Xenova/all-MiniLM-L6-v2',
      model: 'Xenova/all-MiniLM-L6-v2',
    }));

    expect(check.name).toBe('Memory Embedding Backend');
    expect(check.status).toBe('pass');
  });

  it('is registered with a stable JSON id', async () => {
    probeEmbeddingBackend.mockResolvedValue({
      backend: 'onnx',
      configuredModel: 'Xenova/all-MiniLM-L6-v2',
      model: 'Xenova/all-MiniLM-L6-v2',
    });

    // A check without a checkIds entry makes --json runs fail outright
    // before any check executes — so the id being present at all proves
    // it is registered. JSON mode returns { schemaVersion, checks },
    // not the human mode's { results }.
    const ctx = {
      flags: { component: 'memory', json: true },
      args: [],
      config: {} as Record<string, unknown>,
    } as unknown as Parameters<NonNullable<typeof doctorCommand.action>>[0];
    const result = await doctorCommand.action!(ctx);
    const data = result.data as { schemaVersion: number; checks: { id: string; name: string }[] };
    expect(data.checks.map((c) => c.id)).toContain('memory-embedding-backend');
  }, 30000);
});
