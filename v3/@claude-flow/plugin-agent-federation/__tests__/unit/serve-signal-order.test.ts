/**
 * `federation serve` must install its SIGINT/SIGTERM handlers before it prints the ready line. A supervisor that
 * stops the node as soon as it reads that line would otherwise hit Node's default SIGTERM action and kill the
 * process with no shutdown (seen in CI as bin-cli-5156 "expected null to be +0").
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCliCommands } from '../../src/cli-commands.js';

const READY = 'Federation node serving:';

describe('federation serve signal handling', () => {
  afterEach(() => vi.restoreAllMocks());

  it('registers the SIGTERM and SIGINT handlers before printing the ready line, and stops on SIGTERM', async () => {
    const coordinator = {
      initialize: vi.fn(async () => undefined),
      joinPeer: vi.fn(async () => undefined),
      getStatus: () => ({ nodeId: 'node-order' }),
    };
    const serve = createCliCommands(() => coordinator as never, () => undefined)
      .find((c) => c.name === 'federation serve')!;

    const baseTerm = process.listenerCount('SIGTERM');
    const baseInt = process.listenerCount('SIGINT');
    let atReady: { term: number; int: number } | undefined;
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      if (typeof line === 'string' && line.startsWith(READY)) {
        atReady = { term: process.listenerCount('SIGTERM') - baseTerm, int: process.listenerCount('SIGINT') - baseInt };
        queueMicrotask(() => process.emit('SIGTERM'));
      }
    });

    await serve.handler({ _: [], host: '127.0.0.1', port: 0, 'node-id': 'node-order', compliance: 'none' } as never);

    expect(atReady).toEqual({ term: 1, int: 1 });
    // The handler removed both listeners when it stopped.
    expect(process.listenerCount('SIGTERM')).toBe(baseTerm);
    expect(process.listenerCount('SIGINT')).toBe(baseInt);
  });
});
