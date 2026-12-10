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
 * This suite drives the check through `doctorCommand.action()` — the same
 * entry point a real `doctor --component memory` invocation uses — with the
 * probe itself mocked so no model is ever loaded.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { probeEmbeddingBackend } = vi.hoisted(() => ({ probeEmbeddingBackend: vi.fn() }));

// Partial mock: the real memory-initializer, with only the backend probe
// stubbed. Every other lazy import inside the doctor checks keeps its real
// implementation.
vi.mock('../src/memory/memory-initializer.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, probeEmbeddingBackend };
});

import { doctorCommand } from '../src/commands/doctor.js';
import { _resetMemoryRootCache } from '../src/memory/memory-initializer.js';

type HealthCheck = { name: string; status: 'pass' | 'warn' | 'fail'; message: string; fix?: string };
type DoctorData = { passed: number; warnings: number; failed: number; results: HealthCheck[] };

const ORIGINAL_CWD = process.cwd();
let workdir: string;

async function runDoctor(component?: string, extraFlags: Record<string, unknown> = {}) {
  const ctx = {
    flags: { ...(component ? { component } : {}), ...extraFlags },
    args: [],
    config: {} as Record<string, unknown>,
  } as unknown as Parameters<NonNullable<typeof doctorCommand.action>>[0];
  return doctorCommand.action!(ctx);
}

function findCheck(results: HealthCheck[], namePart: string): HealthCheck | undefined {
  return results.find((r) => r.name.includes(namePart));
}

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
    probeEmbeddingBackend.mockResolvedValue({
      backend: 'mock',
      configuredModel: 'Xenova/all-MiniLM-L6-v2',
      model: 'hash-fallback',
      reason: 'no real embedding model could be loaded (no ONNX backend importable)',
    });

    const result = await runDoctor('memory');
    const data = result.data as DoctorData;
    const check = findCheck(data.results, 'Memory Embedding Backend');

    // Pre-fix: this check did not exist — the suite reported healthy while
    // memory ran on hash vectors.
    expect(check).toBeDefined();
    expect(check?.status).toBe('warn');
    expect(check?.message).toContain('Xenova/all-MiniLM-L6-v2');
    expect(check?.message).toMatch(/not semantically meaningful/i);
    expect(check?.fix).toBeDefined();
    // A mock backend is degraded recall, not a broken store.
    expect(check?.status).not.toBe('fail');
  }, 30000);

  it('passes when the probe reports a real backend', async () => {
    probeEmbeddingBackend.mockResolvedValue({
      backend: 'onnx',
      configuredModel: 'Xenova/all-MiniLM-L6-v2',
      model: 'Xenova/all-MiniLM-L6-v2',
    });

    const result = await runDoctor('memory');
    const check = findCheck((result.data as DoctorData).results, 'Memory Embedding Backend');
    expect(check).toBeDefined();
    expect(check?.status).toBe('pass');
  }, 30000);

  it('is registered with a stable JSON id', async () => {
    probeEmbeddingBackend.mockResolvedValue({
      backend: 'onnx',
      configuredModel: 'Xenova/all-MiniLM-L6-v2',
      model: 'Xenova/all-MiniLM-L6-v2',
    });

    // A check without a checkIds entry makes --json runs fail outright
    // before any check executes — so the check being present in the
    // results at all proves its id is registered.
    const result = await runDoctor('memory', { json: true });
    const check = findCheck((result.data as DoctorData).results, 'Memory Embedding Backend');
    expect(check).toBeDefined();
  }, 30000);
});
