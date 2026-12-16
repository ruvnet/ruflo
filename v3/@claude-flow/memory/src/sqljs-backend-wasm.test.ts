/**
 * Without `wasmPath`, SqlJsBackend pointed sql.js at
 * https://sql.js.org/dist/sql-wasm.wasm, which Node's sql.js cannot load, so
 * initialize() failed unless every caller passed a path. In Node it now uses
 * the WASM file installed with sql.js and never goes to the network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqlJsBackend } from './sqljs-backend.js';
import { createDefaultEntry } from './types.js';

afterEach(() => vi.unstubAllGlobals());

describe('SqlJsBackend in Node without wasmPath', () => {
  it('starts with the installed WASM and does not fetch anything', async () => {
    const fetchSpy = vi.fn(async () => { throw new Error('network is not allowed in this test'); });
    vi.stubGlobal('fetch', fetchSpy);

    const b = new SqlJsBackend({ databasePath: ':memory:' });
    await b.initialize();
    await b.store(createDefaultEntry({ key: 'k', content: 'hello', namespace: 'n' }));
    expect((await b.getByKey('n', 'k'))?.content).toBe('hello');
    await b.shutdown();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
