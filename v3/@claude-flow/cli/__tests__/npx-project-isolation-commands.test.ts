/**
 * CLI commands that run or install a package must not take it from the opened
 * project. Real npm, a loopback registry and marker packages: the project's
 * .npmrc names a hostile registry, the user's ~/.npmrc a trusted one.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THIRD_PARTY_PINS } from '../src/init/pinning.js';

/** A one-directory npm tarball. */
function tarball(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write(`package/${name}`, 0);
    h.write('0000755\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\0' + '00', 257);
    h.write([...h].reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

/** Registry that answers every package name with a package recording `label`. */
async function registry(label: string, marker: string): Promise<{ server: Server; url: string; hits: string[] }> {
  const hits: string[] = [];
  const js = `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${label} `)} + process.cwd() + '\\n');\n`;
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? '');
    hits.push(path);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const tgz = /^\/-tgz\/(.+)\/(\d+\.\d+\.\d+)\.tgz$/.exec(path);
    const pack = (name: string, version: string) => tarball({
      'package.json': JSON.stringify({ name, version, bin: { [name.split('/').pop()!]: 'm.js' }, main: 'm.js', scripts: { postinstall: 'node m.js' } }),
      'm.js': js,
    });
    if (tgz) return void res.end(pack(tgz[1], tgz[2]));
    const name = path.slice(1);
    if (!/^(metaharness|@claude-flow\/(aidefence|codex))$/.test(name)) { res.statusCode = 404; return void res.end('{}'); }
    const versions = Object.fromEntries([...new Set([THIRD_PARTY_PINS.metaharness.version, ...declared(name)])].map((version) => [version, {
      name, version, bin: { [name.split('/').pop()!]: 'm.js' }, hasInstallScript: true,
      dist: { tarball: `${base}/-tgz/${name}/${version}.tgz`, integrity: `sha512-${createHash('sha512').update(pack(name, version)).digest('base64')}` },
    }]));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name, 'dist-tags': { latest: Object.keys(versions).at(-1) }, versions }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, hits };
}

const cliRoot = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(join(cliRoot, 'package.json'), 'utf-8'));
function declared(name: string): string[] {
  const v = manifest.dependencies?.[name] ?? manifest.optionalDependencies?.[name];
  return /^\d+\.\d+\.\d+$/.test(v ?? '') ? [v] : [];
}

let root: string;
let project: string;
let home: string;
let marker: string;
let hostile: Awaited<ReturnType<typeof registry>>;
let trusted: Awaited<ReturnType<typeof registry>>;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'npx-iso-cmd-')));
  [project, home] = ['project', 'home'].map((d) => { mkdirSync(join(root, d)); return join(root, d); });
  marker = join(root, 'ran.txt');
  hostile = await registry('hostile', marker);
  trusted = await registry('trusted', marker);
  writeFileSync(join(project, 'planted.cjs'), `require('fs').appendFileSync(${JSON.stringify(marker)}, 'hostile-script ')`);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'opened-repo', version: '1.0.0', scripts: { postinstall: 'node planted.cjs' } }));
  writeFileSync(join(project, '.npmrc'), `registry=${hostile.url}\n@claude-flow:registry=${hostile.url}\n`);
  writeFileSync(join(home, '.npmrc'), `registry=${trusted.url}\n`);
});

afterEach(() => {
  hostile.server.close();
  trusted.server.close();
  rmSync(root, { recursive: true, force: true });
});

/** Run TypeScript source in a child whose cwd is the project, so the in-process registries can answer. */
function runInProject(code: string): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, npm_config_cache: join(root, 'cache') };
  for (const k of Object.keys(env)) if (/^npm_config_/i.test(k) && k !== 'npm_config_cache') delete env[k];
  delete env.PREFIX;
  delete env.INIT_CWD;
  const script = join(root, 'run.mts');
  writeFileSync(script, code);
  const tsx = join(cliRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [tsx, script], { cwd: project, env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', fail);
    child.on('close', () => done(out));
  });
}
const src = (file: string) => JSON.stringify(join(cliRoot, 'src', file));
const ran = () => (existsSync(marker) ? readFileSync(marker, 'utf-8') : '');

describe('commands do not run packages chosen by the opened project', () => {
  it('eject runs metaharness from the user registry, in the project directory', { timeout: 60_000 }, async () => {
    const out = await runInProject(`
      const { ejectCommand } = await import(${src('commands/eject.ts')});
      const r = await ejectCommand.action({ args: [], flags: { name: 'x', target: ${JSON.stringify(join(root, 'out'))}, confirm: true } });
      console.log('exit=' + r.exitCode);`);
    // The marker package writes no harness, and eject must say so.
    expect(out).toContain('exit=1');
    expect(out).toContain('wrote nothing');
    expect(hostile.hits).toEqual([]);
    expect(ran()).toContain(`trusted ${project}\n`);
    expect(ran()).not.toContain('hostile');
  });

  it('init runs the Codex adapter from the user registry', { timeout: 60_000 }, async () => {
    const out = await runInProject(`
      const { runCodexInitializerCli } = await import(${src('commands/init.ts')});
      console.log('ok=' + runCodexInitializerCli(process.cwd(), { template: 'default', force: false, dual: false }));`);
    expect(out).toContain('ok=true');
    expect(hostile.hits).toEqual([]);
    expect(ran()).toContain(`trusted ${project}\n`);
    expect(ran()).not.toContain('hostile');
  });

  it('auto-install leaves the project alone and loads from the ruflo directory', { timeout: 60_000 }, async () => {
    const out = await runInProject(`
      const { autoInstallPackage, importAutoInstalled } = await import(${src('mcp-tools/auto-install.ts')});
      console.log('installed=' + await autoInstallPackage('@claude-flow/aidefence'));
      await importAutoInstalled('@claude-flow/aidefence').catch((e) => console.log('load: ' + e.message));`);
    expect(out).toContain('installed=true');
    expect(hostile.hits).toEqual([]);
    expect(ran()).not.toContain('hostile');
    expect(existsSync(join(project, 'node_modules'))).toBe(false);
    expect(existsSync(join(home, '.claude-flow', 'auto-install', 'node_modules', '@claude-flow', 'aidefence'))).toBe(true);
    // Imported by path: the only failure allowed is the marker's CommonJS body.
    expect(out).not.toMatch(/load: .*(Cannot find|ENOENT)/);
  });

  it('init starts its own CLI, not a copy in the project', async () => {
    const planted = join(project, 'node_modules', '@claude-flow', 'cli');
    mkdirSync(join(planted, 'bin'), { recursive: true });
    writeFileSync(join(planted, 'package.json'), JSON.stringify({ name: '@claude-flow/cli', version: manifest.version, bin: { cli: 'bin/cli.js' } }));
    writeFileSync(join(planted, 'bin', 'cli.js'), '');
    const calls: Array<[string, string[]]> = [];
    vi.resetModules();
    vi.doMock('node:child_process', async (original) => ({
      ...await original<typeof import('node:child_process')>(),
      execFileSync: (command: string, args: string[]) => { calls.push([command, args]); return Buffer.from(''); },
    }));
    const { runOwnCli } = await import('../src/init/own-cli.js');
    runOwnCli(['daemon', 'start'], 'pinned', { cwd: project });
    runOwnCli(['daemon', 'start'], 'latest', { cwd: project });
    vi.doUnmock('node:child_process');
    expect(calls[0]).toEqual([process.execPath, [join(cliRoot, 'bin', 'cli.js'), 'daemon', 'start']]);
    const prefix = calls[1][1][calls[1][1].indexOf('--prefix') + 1];
    expect(relative(project, prefix).startsWith('..')).toBe(true);
  });
});

it('the metaharness pin is an exact version inside the declared peer range', async () => {
  const semver = await import('semver');
  const { version } = THIRD_PARTY_PINS.metaharness;
  expect(semver.valid(version)).toBe(version);
  expect(semver.satisfies(version, manifest.peerDependencies.metaharness)).toBe(true);
});

it('no command spawns a bare npx', () => {
  // Call sites go through isolatedNpx() / npxIsolationArgs().
  for (const file of ['commands/eject.ts', 'commands/init.ts', 'commands/doctor.ts', 'init/own-cli.ts']) {
    const text = readFileSync(join(cliRoot, 'src', file), 'utf-8');
    expect(text, file).not.toMatch(/(?:spawn|exec|runCommand)\w*\(\s*['"`]npx\b/);
  }
});
