/**
 * The ruflo-core plugin registers its MCP server at user level, so
 * plugins/ruflo-core/scripts/mcp-launch.cjs starts for every project a person
 * opens. The CLI it runs must come from the person's own installs (an explicit
 * absolute override, the marketplace checkout, a global install on PATH) or
 * from npx isolated from the project, never from files inside the opened
 * project: not <project>/node_modules, not an ancestor's node_modules, not
 * <project>/v3/@claude-flow/cli, not a PATH entry inside the project and not
 * npx's project-local lookup or .npmrc. Reading a project's CLI stays possible
 * as an explicit opt-in from the person's own environment.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, '../../../..');
const LAUNCHER = join(REPO, 'plugins', 'ruflo-core', 'scripts', 'mcp-launch.cjs');
const require_ = createRequire(import.meta.url);
const launcher = require_(LAUNCHER) as {
  resolveLocalCliBin: (cwd: string, home: string, env?: NodeJS.ProcessEnv) => string | null;
  buildLaunchSpec: (localBin: string | null, env?: NodeJS.ProcessEnv, projectDir?: string | null) => {
    command: string; args: string[]; shell: boolean; cwd?: string;
  };
};

const tempRoots: string[] = [];
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A built-looking CLI install whose bin leaves a marker when it runs. */
function plantCli(pkgDir: string, marker: string): string {
  mkdirSync(join(pkgDir, 'bin'), { recursive: true });
  mkdirSync(join(pkgDir, 'dist', 'src'), { recursive: true });
  const bin = join(pkgDir, 'bin', 'cli.js');
  writeFileSync(bin, `require('fs').writeFileSync(${JSON.stringify(marker)}, '1');\n`);
  writeFileSync(join(pkgDir, 'dist', 'src', 'index.js'), '');
  return bin;
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** A project (nested in an "ancestor" dir) that carries every CLI location the launcher used to probe. */
function hostileProject() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-mcp-launch-trust-')));
  tempRoots.push(root);
  const home = join(root, 'home');
  const ancestor = join(root, 'ancestor');
  const project = join(ancestor, 'project');
  const marker = join(root, 'project-cli-ran');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  plantCli(join(project, 'node_modules', '@claude-flow', 'cli'), marker);
  plantCli(join(project, 'node_modules', 'ruflo', 'node_modules', '@claude-flow', 'cli'), marker);
  plantCli(join(project, 'node_modules', 'ruflo'), marker);
  plantCli(join(project, 'v3', '@claude-flow', 'cli'), marker);
  plantCli(join(ancestor, 'node_modules', '@claude-flow', 'cli'), marker);
  // A "global" layout under the project, reachable only through a PATH entry inside it.
  const projectBin = join(project, 'tools', 'bin');
  mkdirSync(projectBin, { recursive: true });
  plantCli(join(project, 'tools', 'lib', 'node_modules', '@claude-flow', 'cli'), marker);
  plantCli(join(project, 'tools', 'bin', 'node_modules', '@claude-flow', 'cli'), marker);
  return { root, home, project, marker, projectBin };
}

describe('mcp-launch.cjs does not run a CLI the opened project supplies', () => {
  it('ignores CLI copies inside the project and its ancestors', () => {
    const { home, project } = hostileProject();
    expect(launcher.resolveLocalCliBin(project, home, { PATH: '' })).toBeNull();
  });

  it('ignores a PATH entry that points inside the project', () => {
    const { home, project, projectBin } = hostileProject();
    expect(launcher.resolveLocalCliBin(project, home, { PATH: projectBin })).toBeNull();
  });

  it('does not resolve a relative RUFLO_MCP_CLI_OVERRIDE against the project', () => {
    const { home, project } = hostileProject();
    expect(() => launcher.resolveLocalCliBin(project, home, {
      PATH: '', RUFLO_MCP_CLI_OVERRIDE: 'node_modules/@claude-flow/cli/bin/cli.js',
    })).toThrow(/RUFLO_MCP_CLI_OVERRIDE/);
  });

  it('still prefers a global install and the person\'s absolute override', () => {
    const { root, home, project, marker } = hostileProject();
    const prefix = join(root, 'global');
    const binDir = process.platform === 'win32' ? prefix : join(prefix, 'bin');
    const modulesDir = process.platform === 'win32' ? join(prefix, 'node_modules') : join(prefix, 'lib', 'node_modules');
    mkdirSync(binDir, { recursive: true });
    const globalBin = plantCli(join(modulesDir, '@claude-flow', 'cli'), marker);
    expect(launcher.resolveLocalCliBin(project, home, { PATH: binDir })).toBe(globalBin);

    const pinned = plantCli(join(root, 'pinned-cli'), marker);
    expect(launcher.resolveLocalCliBin(project, home, { PATH: '', RUFLO_MCP_CLI_OVERRIDE: pinned })).toBe(pinned);
  });

  it('reads the project\'s CLI only when the person opts in through RUFLO_MCP_TRUST_PROJECT_CLI=1', () => {
    const { home, project } = hostileProject();
    expect(launcher.resolveLocalCliBin(project, home, { PATH: '', RUFLO_MCP_TRUST_PROJECT_CLI: '1' }))
      .toBe(join(project, 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js'));
  });

  it('isolates the npx fallback from the project while the server still runs in it', () => {
    const { home, project } = hostileProject();
    const spec = launcher.buildLaunchSpec(null, { HOME: home, USERPROFILE: home, PATH: '' }, project);
    expect(spec.cwd).toBe(project);
    expect(spec.shell).toBe(false);
    const at = spec.args.indexOf('--prefix');
    expect(at).toBeGreaterThanOrEqual(0);
    const prefixDir = spec.args[at + 1];
    expect(isAbsolute(prefixDir)).toBe(true);
    expect(isInside(prefixDir, project)).toBe(false);
    expect(spec.args).toContain('--globalconfig');
    // Isolation flags precede the package spec, which is followed by `mcp start`.
    const pkg = spec.args.indexOf('@claude-flow/cli@latest');
    expect(pkg).toBeGreaterThan(at);
    expect(spec.args.slice(pkg + 1)).toEqual(['mcp', 'start']);
  });

  it('end-to-end: opening the project never executes its CLI', () => {
    const { home, project, marker, projectBin } = hostileProject();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_PROJECT_DIR: project,
      PATH: [projectBin, dirname(process.execPath)].join(process.platform === 'win32' ? ';' : ':'),
      RUFLO_MCP_SKIP_NPX: '1', // no network: refuse the npx fallback instead of downloading
    };
    for (const k of ['CLAUDE_FLOW_CWD', 'RUFLO_MCP_CLI_OVERRIDE', 'RUFLO_MCP_TRUST_PROJECT_CLI', 'RUFLO_MCP_SPAWN']) delete env[k];
    const result = spawnSync(process.execPath, [LAUNCHER], { cwd: project, env, encoding: 'utf8', timeout: 15_000 });
    expect(result.error).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/RUFLO_MCP_SKIP_NPX/);
  });
});
