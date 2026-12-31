/**
 * getBridgeDb() is async, and it runs inside fire-and-forget edge writes from
 * hook tools. Its RFE1 header sniff (#2889) reads through a short-lived child
 * (#4040). Spawning that child with execFileSync held the event loop for the
 * child's whole start-up (255 ms observed on a CI runner), stalling unrelated
 * tool responses. The open path must use the async child instead, and still
 * recognise an encrypted store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ruflo-ge-async-'));
});

afterEach(() => {
  vi.doUnmock('child_process');
  vi.resetModules();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function writerWithChildSpies() {
  vi.resetModules();
  const real = await vi.importActual<typeof import('child_process')>('child_process');
  const syncSpy = vi.fn(real.execFileSync);
  const asyncSpy = vi.fn(real.execFile);
  vi.doMock('child_process', () => ({ ...real, execFileSync: syncSpy, execFile: asyncSpy }));
  const gw = await import('../src/memory/graph-edge-writer.js');
  return { gw, syncSpy, asyncSpy };
}

describe.skipIf(process.platform === 'win32')('graph-edge-writer header sniff on the async open path', () => {
  it('detects an RFE1-encrypted store through the async child, never execFileSync', async () => {
    const { encryptBuffer } = await import('../src/encryption/vault.js');
    const dbPath = join(root, 'memory.db');
    writeFileSync(dbPath, encryptBuffer(Buffer.from('payload'), randomBytes(32)));

    const { gw, syncSpy, asyncSpy } = await writerWithChildSpies();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await gw.getBridgeDb(dbPath)).toBeNull();
    expect(asyncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).not.toHaveBeenCalled();
    gw._resetRfe1WarningFlag();
  });
});
