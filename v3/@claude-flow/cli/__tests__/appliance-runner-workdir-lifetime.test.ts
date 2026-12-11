/**
 * `RvfaRunner` extracts the appliance into a temp workdir and spawns a child
 * with that directory as its cwd. `runNative`/`runContainer`/`runVerify` used
 * to `return spawnAsync(...)` inside a `try/finally` whose cleanup removed the
 * workdir immediately - before the async function's returned promise settled.
 * The child then raced the deletion and intermittently died with
 * `Cannot find module .../ruflo-bundle.js`.
 *
 * This test pins the ordering directly: the workdir must not be removed until
 * the child has emitted `close`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const events: string[] = [];

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      events.push('spawn');
      const child = new EventEmitter() as unknown as import('node:child_process').ChildProcess;
      // spawnAsync only needs the stdio streams to be event emitters.
      (child as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
      (child as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
      setTimeout(() => {
        events.push('close');
        child.emit('close', 0);
      }, 25);
      return child;
    }),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: vi.fn(async (path: string, options?: { recursive?: boolean; force?: boolean }) => {
      events.push('rm');
      return actual.rm(path, options);
    }),
  };
});

import { RvfaWriter } from '../src/appliance/rvfa-format.js';
import { RvfaRunner } from '../src/appliance/rvfa-runner.js';

function makeAppliance(): { file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'rvfa-lifetime-'));
  const file = join(dir, 'test.rvf');
  const writer = new RvfaWriter({
    name: 'lifetime-test',
    profile: 'cloud',
    boot: { entrypoint: 'node', args: [], env: {}, isolation: 'native' },
    models: { provider: 'ruvllm' },
  });
  writer.addSection('ruflo', Buffer.from("console.log('ok')\n"), { compression: 'none' });
  writeFileSync(file, writer.build());
  return { file, dir };
}

describe('RvfaRunner workdir lifetime', () => {
  beforeEach(() => {
    events.length = 0;
  });

  it('removes the workdir only after the spawned process closes', async () => {
    const { file, dir } = makeAppliance();
    try {
      const runner = await RvfaRunner.fromFile(file);
      const result = await runner.boot({ mode: 'cli', isolation: 'native' });

      expect(result.exitCode).toBe(0);
      const spawnIndex = events.indexOf('spawn');
      const closeIndex = events.indexOf('close');
      const rmIndex = events.indexOf('rm');
      expect(spawnIndex).toBeGreaterThanOrEqual(0);
      expect(closeIndex).toBeGreaterThan(spawnIndex);
      expect(rmIndex).toBeGreaterThan(closeIndex);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
