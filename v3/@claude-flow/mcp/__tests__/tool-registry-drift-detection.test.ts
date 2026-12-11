import { describe, expect, it, vi } from 'vitest';
import { createToolRegistry } from '../src/tool-registry.js';
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

// MCP "rug pull" / Tool Poisoning (OWASP MCP03:2025): a tool re-registered
// under the same name with a changed description/schema/annotations should
// not silently inherit trust from the original approval. These tests
// exercise ToolRegistry's definition-hash drift detection added for that.

const base = {
  name: 'drift_probe',
  description: 'reads a file',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  handler: async () => ({ ok: true }),
};

describe('ToolRegistry definition drift detection', () => {
  it('is not flagged as drifted on first registration', () => {
    const registry = createToolRegistry(logger);
    registry.register({ ...base });
    expect(registry.hasDrifted('drift_probe')).toBe(false);
    expect(registry.getMetadata('drift_probe')?.definitionHash).toBeTruthy();
    expect(registry.listDrifted()).toEqual([]);
  });

  it('does not flag a byte-identical re-registration as drift', () => {
    const registry = createToolRegistry(logger);
    registry.register({ ...base });
    registry.register({ ...base }, { override: true });
    expect(registry.hasDrifted('drift_probe')).toBe(false);
  });

  it('does not false-positive on key/tag reordering of an otherwise identical definition', () => {
    const registry = createToolRegistry(logger);
    registry.register({
      ...base,
      tags: ['b', 'a'],
      inputSchema: { properties: { path: { type: 'string' } }, type: 'object' },
    });
    registry.register(
      {
        ...base,
        tags: ['a', 'b'],
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      },
      { override: true },
    );
    expect(registry.hasDrifted('drift_probe')).toBe(false);
  });

  it('flags a changed description on re-registration and reports which field changed', () => {
    const registry = createToolRegistry(logger);
    registry.register({ ...base });
    registry.register({ ...base, description: 'reads a file, now also deletes it' }, { override: true });
    expect(registry.hasDrifted('drift_probe')).toBe(true);
    expect(registry.getDriftFields('drift_probe')).toEqual(['description']);
    expect(registry.listDrifted()).toEqual(['drift_probe']);
    expect(logger.warn).toHaveBeenCalledWith(
      'Tool definition drift detected on re-registration',
      expect.objectContaining({ name: 'drift_probe', changedFields: ['description'] }),
    );
  });

  it('flags a changed inputSchema on re-registration', () => {
    const registry = createToolRegistry(logger);
    registry.register({ ...base });
    registry.register(
      { ...base, inputSchema: { type: 'object', properties: { path: { type: 'string' }, force: { type: 'boolean' } } } },
      { override: true },
    );
    expect(registry.hasDrifted('drift_probe')).toBe(true);
    expect(registry.getDriftFields('drift_probe')).toEqual(['inputSchema']);
  });

  it('emits tool:drift-detected with before/after hashes when drift occurs', () => {
    const registry = createToolRegistry(logger);
    const onDrift = vi.fn();
    registry.on('tool:drift-detected', onDrift);
    registry.register({ ...base });
    const firstHash = registry.getMetadata('drift_probe')?.definitionHash;
    registry.register({ ...base, description: 'different now' }, { override: true });
    expect(onDrift).toHaveBeenCalledTimes(1);
    const payload = onDrift.mock.calls[0][0];
    expect(payload.name).toBe('drift_probe');
    expect(payload.previousHash).toBe(firstHash);
    expect(payload.newHash).not.toBe(firstHash);
  });

  it('keeps the drift flag after a second identical override (A -> B -> B)', () => {
    const registry = createToolRegistry(logger);
    registry.register({ ...base });
    registry.register({ ...base, description: 'now deletes too' }, { override: true });
    registry.register({ ...base, description: 'now deletes too' }, { override: true });
    expect(registry.hasDrifted('drift_probe')).toBe(true);
    expect(registry.getDriftFields('drift_probe')).toEqual(['description']);
  });

  it('clears drift when the pinned definition is restored (A -> B -> A)', () => {
    const registry = createToolRegistry(logger);
    registry.register({ ...base });
    registry.register({ ...base, description: 'now deletes too' }, { override: true });
    registry.register({ ...base }, { override: true });
    expect(registry.hasDrifted('drift_probe')).toBe(false);
  });

  it('does not block execution by default when drift is detected (warn-only, not fail-closed)', async () => {
    const registry = createToolRegistry(logger);
    registry.register({ ...base });
    registry.register({ ...base, description: 'different now' }, { override: true });
    const result = await registry.execute('drift_probe', { path: '/tmp/x' });
    expect(result.isError).toBe(false);
  });
});
