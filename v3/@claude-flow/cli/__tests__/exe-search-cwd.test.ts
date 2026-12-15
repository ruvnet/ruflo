/**
 * SECURITY (Windows): for a bare command name (`git`, `gh`, `agent-browser`,
 * `npx`), CreateProcess, libuv's spawn, cmd.exe and where.exe look in the
 * current directory before PATH. ruflo runs with the opened project as its
 * working directory, so an `agent-browser.exe` committed to a repository ran
 * as soon as the MCP server started (mcp-client probes it at load), and
 * `gh.exe`/`git.exe` ran on github tool calls.
 *
 * Fix: the CLI entry points set NoDefaultCurrentDirectoryInExePath before
 * anything spawns, and the where.exe-based browser resolver ignores answers
 * from the current directory (where.exe does not honour that switch).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAgentBrowserLaunch, resolveNpxLaunch } from '../src/runtime/browser-command.js';

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const NPM_BIN = 'C:\\Users\\dev\\AppData\\Roaming\\npm';
const AB_ROOT = `${NPM_BIN}\\node_modules\\agent-browser`;
const AB_ENTRY = `${AB_ROOT}\\bin\\agent-browser.js`;
const PROJECT = 'C:\\work\\cloned-repo';

function windows(files: Record<string, string | true>, where: Record<string, string[]>, path = NPM_BIN) {
  return {
    platform: 'win32' as const,
    nodeExecutable: NODE,
    cwd: PROJECT,
    env: { PATH: path },
    fileExists: (p: string) => p in files,
    readFile: (p: string) => {
      const v = files[p];
      if (typeof v !== 'string') throw new Error(`ENOENT ${p}`);
      return v;
    },
    lookup: (_command: string, args: string[]) => {
      const found = where[args[0]];
      if (!found) throw new Error('INFO: Could not find files');
      return found.join('\r\n') + '\r\n';
    },
  };
}

const npmShim = {
  [`${AB_ROOT}\\package.json`]: JSON.stringify({ bin: { 'agent-browser': 'bin/agent-browser.js' } }),
  [AB_ENTRY]: true as const,
};

describe('browser launch resolution ignores the project directory', () => {
  it('skips an agent-browser.exe in the working directory and uses the one on PATH', () => {
    const planted = `${PROJECT}\\agent-browser.exe`;
    const opts = windows({ [planted]: true, ...npmShim }, { 'agent-browser': [planted, `${NPM_BIN}\\agent-browser.cmd`] });
    expect(resolveAgentBrowserLaunch(opts)).toEqual({ command: NODE, argsPrefix: [AB_ENTRY] });
  });

  it('finds nothing when the only match is in the working directory (any case)', () => {
    const planted = 'c:\\WORK\\Cloned-Repo\\agent-browser.exe';
    expect(resolveAgentBrowserLaunch(windows({ [planted]: true }, { 'agent-browser': [planted] }))).toBeNull();
  });

  it('skips a match reached through a relative PATH entry', () => {
    const planted = `${PROJECT}\\tools\\agent-browser.exe`;
    const opts = windows({ [planted]: true }, { 'agent-browser': [planted] }, `tools;${NPM_BIN}`);
    expect(resolveAgentBrowserLaunch(opts)).toBeNull();
  });

  it('does not take npx-cli.js from an npx shim in the working directory', () => {
    const planted = `${PROJECT}\\node_modules\\npm\\bin\\npx-cli.js`;
    const opts = windows({ [planted]: true }, { npx: [`${PROJECT}\\npx.cmd`] });
    expect(resolveNpxLaunch(opts)).toBeNull();
  });
});

describe('the CLI entry points switch off the current-directory search', () => {
  it('disableCwdExecutableSearch sets the switch on Windows only', async () => {
    const { disableCwdExecutableSearch } = await import('../src/runtime/exe-search.js');
    const win: NodeJS.ProcessEnv = {};
    disableCwdExecutableSearch(win, 'win32');
    expect(win.NoDefaultCurrentDirectoryInExePath).toBe('1');
    const linux: NodeJS.ProcessEnv = {};
    disableCwdExecutableSearch(linux, 'linux');
    expect(linux).toEqual({});
  });

  const INLINE = "if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';";

  it('bin/cli.js sets it inline before loading anything from dist/', () => {
    const src = readFileSync(join(__dirname, '..', 'bin', 'cli.js'), 'utf8');
    const guard = src.indexOf(INLINE);
    expect(guard).toBeGreaterThan(-1);
    expect(src.search(/import\('\.\.\/dist\//)).toBeGreaterThan(guard);
    expect(src).not.toMatch(/^import .*'\.\.\/dist\//m); // still starts without dist/
  });

  it('ruflo/bin/ruflo.js sets it before loading the CLI (CLI mode skips bin/cli.js)', () => {
    const src = readFileSync(join(__dirname, '..', '..', '..', '..', 'ruflo', 'bin', 'ruflo.js'), 'utf8');
    const guard = src.indexOf(INLINE);
    expect(guard).toBeGreaterThan(-1);
    expect(src.indexOf('await import(')).toBeGreaterThan(guard);
  });

  it('mcp-client imports it before anything else (bin/mcp-server.js loads it first)', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'mcp-client.ts'), 'utf8');
    const firstImport = src.match(/^import .*$/m)?.[0];
    expect(firstImport).toBe("import './runtime/exe-search.js';");
    const server = readFileSync(join(__dirname, '..', 'bin', 'mcp-server.js'), 'utf8');
    const firstDist = server.match(/^import .*'\.\.\/dist\/.*$/m)?.[0];
    expect(firstDist).toMatch(/mcp-client\.js';$/);
  });
});

describe.runIf(process.platform === 'win32')('the switch stops Node and cmd.exe from running a planted exe', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ruflo-exe-cwd-'));
  const probe = 'ruflo-cwd-probe';
  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  // hostname.exe prints the computer name and exits: harmless to run.
  copyFileSync(join(system32, 'hostname.exe'), join(dir, `${probe}.exe`));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function runIn(withSwitch: boolean) {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath') env[k] = v;
    }
    env.PATH = system32; // the probe is not on PATH: only the cwd has it
    if (withSwitch) env.NoDefaultCurrentDirectoryInExePath = '1';
    const script = [
      "const cp = require('child_process'); const out = [];",
      `try { cp.execFileSync('${probe}', { stdio: 'ignore' }); out.push('execFile:ran'); } catch { out.push('execFile:blocked'); }`,
      `try { cp.execSync('${probe}', { stdio: 'ignore' }); out.push('shell:ran'); } catch { out.push('shell:blocked'); }`,
      'console.log(out.join(" "));',
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', script], { cwd: dir, env, encoding: 'utf8' });
    return r.stdout.trim();
  }

  it('runs the planted exe without the switch (the hazard)', () => {
    expect(existsSync(join(dir, `${probe}.exe`))).toBe(true);
    expect(runIn(false)).toBe('execFile:ran shell:ran');
  });

  it('does not run it with the switch set', () => {
    expect(runIn(true)).toBe('execFile:blocked shell:blocked');
  });
});
