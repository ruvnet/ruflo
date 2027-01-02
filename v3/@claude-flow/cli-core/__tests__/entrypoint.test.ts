/**
 * ruvnet/ruflo#5433 — the bin-entry main-module check in src/index.ts tried
 * to use CommonJS `require('node:fs')` / `require('node:url')` from inside
 * an ESM module (`"type": "module"` in package.json). `require` does not
 * exist there, so the realpath comparison always threw and was swallowed by
 * the surrounding try/catch, leaving only the fallback regex
 * (`/claude-flow-core|cli-core\/dist\//`) actually deciding whether to run
 * the CLI. A symlink to the entry file whose name/path doesn't mention
 * either string — e.g. a neutral alias some other installer or wrapper
 * script might create — made the regex miss too, so the process printed
 * nothing and exited 0 instead of running.
 *
 * The fix replaces the two `require()` calls with the `realpathSync`
 * (node:fs) and `fileURLToPath` (node:url) already available as ESM
 * imports, so the primary realpath comparison actually runs instead of
 * throwing every time.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(PKG_ROOT, 'dist', 'src', 'index.js');
const PKG_VERSION: string = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf-8')).version;

function run(entry: string, args: string[]) {
  return execFileSync(process.execPath, [entry, ...args], { encoding: 'utf-8' });
}

describe('#5433 cli-core bin-entry main-module detection', () => {
  let dir: string;
  let neutralLink: string;

  beforeAll(() => {
    if (!existsSync(ENTRY)) {
      execFileSync('npx', ['tsc'], { cwd: PKG_ROOT, stdio: 'inherit' });
    }
  }, 60_000);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-core-entrypoint-'));
    // Deliberately avoids both "claude-flow-core" and "cli-core/dist/" so the
    // pre-fix fallback regex cannot match it — only the realpath comparison can.
    neutralLink = join(dir, 'totally-unrelated-alias');
    symlinkSync(ENTRY, neutralLink);
  });

  it('dispatches --version when invoked directly', () => {
    expect(run(ENTRY, ['--version']).trim()).toBe(PKG_VERSION);
  });

  it('dispatches --version through a neutrally-named symlink (the regression)', () => {
    expect(run(neutralLink, ['--version']).trim()).toBe(PKG_VERSION);
  });

  it('dispatches --help identically whether invoked directly or via the symlink', () => {
    const direct = run(ENTRY, ['--help']);
    const linked = run(neutralLink, ['--help']);
    expect(linked).toBe(direct);
    expect(direct).toContain('@claude-flow/cli-core');
  });

  it('dispatches memory subcommands through the symlink', () => {
    const memDir = mkdtempSync(join(tmpdir(), 'cli-core-entrypoint-mem-'));
    try {
      const memPath = join(memDir, 'memory.json');
      run(neutralLink, ['memory', 'store', 'k', 'v', '--path', memPath]);
      const out = run(neutralLink, ['memory', 'retrieve', 'k', '--path', memPath, '--format=json']);
      expect(JSON.parse(out).value).toBe('v');
    } finally {
      rmSync(memDir, { recursive: true, force: true });
    }
  });

  it('does not run the CLI or exit the process on a plain programmatic import', async () => {
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `import(${JSON.stringify(`file://${ENTRY}`)}).then(() => console.log('IMPORT_OK'));`],
      { encoding: 'utf-8' },
    );
    // A programmatic import must not dispatch any CLI subcommand (no usage
    // screen, no version, no memory output) and must let the script finish
    // normally rather than calling process.exit() from inside the module.
    expect(out.trim()).toBe('IMPORT_OK');
  });
});
