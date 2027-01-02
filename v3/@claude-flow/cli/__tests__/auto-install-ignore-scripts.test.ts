/**
 * Auto-install (`npm install` of an optional package, e.g. @claude-flow/aidefence)
 * loads the package as a library, so its install-time lifecycle scripts never
 * need to run. The args keep the ruflo-owned prefix and add --ignore-scripts.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { autoInstallDir, isolatedInstallArgs } from '../src/runtime/npx-isolation.js';

describe('isolatedInstallArgs', () => {
  let home: string | undefined;
  afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); home = undefined; });

  it('installs into the ruflo directory with lifecycle scripts off', () => {
    home = mkdtempSync(join(tmpdir(), 'ruflo-auto-install-'));
    const args = isolatedInstallArgs('@claude-flow/aidefence@3.2.3', home);
    expect(args[0]).toBe('install');
    expect(args[args.indexOf('--prefix') + 1]).toBe(autoInstallDir(home));
    expect(args).toContain('@claude-flow/aidefence@3.2.3');
    expect(args).toContain('--ignore-scripts');
  });
});
