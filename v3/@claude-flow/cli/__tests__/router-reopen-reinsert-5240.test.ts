import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// #5240: the native router reopens .swarm/ruvector.db in every new process and
// re-inserts the same pattern ids. In @ruvector/router 0.1.34 that corrupts the
// id→vector mapping, so the second process answered "api-task" (56%) where the
// first answered "testing-task" (71%). Each route runs in its own process,
// because the store's lock is held for the whole life of the process that
// opened it.

const require = createRequire(import.meta.url);
let nativeRouterAvailable = false;
try {
  require('@ruvector/router');
  nativeRouterAvailable = true;
} catch { /* optional native dependency not installed */ }

let projectRoot: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'ruflo-router-reopen-'));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

function routeInFreshProcess(task: string): { primaryAgent: string; pattern: string; confidence: number; method: string } {
  const moduleUrl = new URL('../src/mcp-tools/hooks-tools.ts', import.meta.url).href;
  const loader = pathToFileURL(require.resolve('tsx')).href;
  const script = `
    const { routeTaskForBench } = await import(${JSON.stringify(moduleUrl)});
    const r = await routeTaskForBench(${JSON.stringify(task)}, { embedder: 'hash' });
    process.stdout.write('RESULT ' + JSON.stringify(r) + '\\n');
  `;
  const env = { ...process.env };
  delete env.CLAUDE_FLOW_DISABLE_NATIVE_ROUTER;
  delete env.CLAUDE_FLOW_MEMORY_PATH;
  const out = execFileSync(process.execPath, ['--import', loader, '--input-type=module', '-e', script], {
    cwd: projectRoot,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  const line = out.split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) throw new Error(`no result line in child output:\n${out}`);
  return JSON.parse(line.slice('RESULT '.length));
}

describe.skipIf(!nativeRouterAvailable)('native router reopen (#5240)', () => {
  it('routes the same task the same way after the store already exists', () => {
    const task = 'write a unit test for the tokeniser';

    const first = routeInFreshProcess(task);
    expect(existsSync(join(projectRoot, '.swarm', 'ruvector.db'))).toBe(true);
    const second = routeInFreshProcess(task);
    const third = routeInFreshProcess(task);

    // A silent fallback to the JS router would pass the comparisons below
    // without exercising the reopened native store.
    expect(first.method).toBe('semantic-native');
    expect(first.pattern).toBe('testing-task');
    expect(second).toEqual(first);
    expect(third).toEqual(first);
  }, 180_000);
});
