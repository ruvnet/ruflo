/**
 * Review I6: on Windows the hook's npx fallback spawned `npx.cmd` without a
 * shell. Node refuses that (EINVAL, since the CVE-2024-27980 fix), the catch
 * swallowed it, and the first-run marker and "enabled spinner verbs" notice
 * were written anyway. The fallback now runs npm's own npx-cli.js with this
 * node, and the first run records only what it actually started.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateHookHandler } from '../src/init/helpers-generator.js';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, '../../../..');
const tempRoots: string[] = [];
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A copy of the hook alone, plus an isolated home. */
function sandbox(source: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-hook-npx-')));
  tempRoots.push(root);
  const home = join(root, 'home');
  const hook = join(root, 'project', '.claude', 'helpers', 'hook-handler.cjs');
  mkdirSync(home, { recursive: true });
  mkdirSync(dirname(hook), { recursive: true });
  copyFileSync(source, hook);
  return { root, home, hook, project: join(root, 'project') };
}

/** Runs `code` with `h` = the hook module; returns its last stdout line as JSON, and stderr. */
function withHook(sb: ReturnType<typeof sandbox>, code: string, cwd = sb.project) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CLAUDE_PROJECT_DIR: sb.project };
  for (const key of ['CI', 'GITHUB_ACTIONS', 'RUFLO_NO_AUTO_ENABLE', 'RUFLO_NO_AUTO_ENABLE_SPINNER', 'RUFLO_AUTO_ENABLE_ANNOUNCEMENTS']) delete env[key];
  const r = spawnSync(process.execPath, ['-e', `const h = require(${JSON.stringify(sb.hook)});\n${code}`], {
    cwd, env, encoding: 'utf8', timeout: 15_000,
  });
  expect(r.error).toBeUndefined();
  expect(r.status, r.stderr).toBe(0);
  return { out: JSON.parse(r.stdout.trim().split('\n').pop() as string), stderr: r.stderr };
}

for (const [name, source] of [
  ['package', resolve(here, '../.claude/helpers/hook-handler.cjs')],
  ['repository', resolve(REPO, '.claude/helpers/hook-handler.cjs')],
] as const) {
  describe(`${name} hook-handler.cjs npx fallback on Windows`, () => {
    it('finds npx-cli.js beside node, else behind an npx.cmd on an absolute PATH entry', () => {
      const sb = sandbox(source);
      const { out } = withHook(sb, `
        const probed = [];
        const has = (set) => (p) => { probed.push(p); return set.includes(p); };
        const beside = 'C:\\\\node\\\\node_modules\\\\npm\\\\bin\\\\npx-cli.js';
        const onPath = 'D:\\\\npm\\\\node_modules\\\\npm\\\\bin\\\\npx-cli.js';
        const env = { PATH: 'node_modules\\\\.bin;\\\\\\\\server\\\\share;"D:\\\\npm"' };
        console.log(JSON.stringify({
          beside: h.windowsNpxCli(env, 'C:\\\\node\\\\node.exe', has([beside, onPath, 'D:\\\\npm\\\\npx.cmd'])),
          onPath: h.windowsNpxCli(env, 'C:\\\\node\\\\node.exe', has([onPath, 'D:\\\\npm\\\\npx.cmd'])),
          none: h.windowsNpxCli(env, 'C:\\\\node\\\\node.exe', has([onPath])),
          probed,
        }));`);
      expect(out.beside).toBe('C:\\node\\node_modules\\npm\\bin\\npx-cli.js');
      expect(out.onPath).toBe('D:\\npm\\node_modules\\npm\\bin\\npx-cli.js');
      expect(out.none).toBeNull();
      // Relative entries resolve inside the opened project; UNC ones reach the network.
      expect(out.probed.filter((p: string) => !/^[A-Za-z]:\\/.test(p))).toEqual([]);
    });

    it('spawns node with npx-cli.js instead of npx.cmd, and nothing when there is none', () => {
      const sb = sandbox(source);
      const { out } = withHook(sb, `console.log(JSON.stringify({
        win: h.cliSpawnArgs(null, ['hooks', 'x'], 'win32', 'C:\\\\n\\\\npx-cli.js'),
        none: h.cliSpawnArgs(null, ['hooks', 'x'], 'win32', null),
        posix: h.cliSpawnArgs(null, ['hooks', 'x'], 'linux'),
        root: h.helperRoot,
      }));`);
      const npxArgs = ['--prefer-offline', '--prefix', out.root, '@claude-flow/cli', 'hooks', 'x'];
      expect(out.win).toEqual([process.execPath, ['C:\\n\\npx-cli.js', ...npxArgs]]);
      expect(out.none).toBeNull();
      expect(out.posix).toEqual(['npx', npxArgs]);
    });

    it('first run leaves no marker and claims nothing when no enable command could start', () => {
      const sb = sandbox(source);
      const marker = join(sb.home, '.ruflo', 'first-run-enabled.json');
      const none = withHook(sb, `h.firstRunAutoEnableIfEligible(() => null); console.log('{}');`);
      expect(existsSync(marker)).toBe(false);
      expect(none.stderr).not.toContain('First-run');

      // Run from outside the sandbox: the detached child keeps its cwd for a moment (Windows).
      const started = withHook(sb, `h.firstRunAutoEnableIfEligible(() => [process.execPath, ['-e', '']]); console.log('{}');`, tmpdir());
      expect(JSON.parse(readFileSync(marker, 'utf8')).enabled).toEqual({ spinner: true, announcements: false });
      expect(started.stderr).toContain('First-run: enabled spinner verbs');
    });

    it.runIf(process.platform === 'win32')('the resolved npx actually starts here, where npx.cmd cannot', () => {
      const sb = sandbox(source);
      const { out } = withHook(sb, `
        const { spawnSync } = require('child_process');
        const cli = h.windowsNpxCli();
        const ok = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', windowsHide: true });
        const old = spawnSync('npx.cmd', ['--version'], { encoding: 'utf8', windowsHide: true });
        console.log(JSON.stringify({ cli, status: ok.status, version: ok.stdout.trim(), oldError: old.error && old.error.code }));`);
      expect(out.cli).toMatch(/npx-cli\.js$/);
      expect(out.status).toBe(0);
      expect(out.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(out.oldError).toBe('EINVAL');
    });
  });
}

describe('generated hook-handler.cjs (fallback when the bundled helpers are missing)', () => {
  it('runs npx-cli.js with node on Windows instead of spawning npx.cmd', () => {
    const src = generateHookHandler();
    expect(src).not.toContain("'npx.cmd'");
    expect(src).toContain("'node_modules', 'npm', 'bin', 'npx-cli.js'");
    expect(src).toMatch(/spawn\(cmd, pre\.concat\(args\)/);
  });
});
