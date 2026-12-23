/**
 * CLI commands that run or install a package must not take it from the opened
 * project. Real npm, loopback registries and marker packages: the project's
 * .npmrc names a hostile registry, the user's ~/.npmrc a trusted one.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ejectCommand } from '../src/commands/eject.js';
import { runCodexInitializerCli } from '../src/commands/init.js';
import { autoInstallPackage, importAutoInstalled, resetInstallAttempts } from '../src/mcp-tools/auto-install.js';
import { THIRD_PARTY_PINS } from '../src/init/pinning.js';

const cliRoot = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(join(cliRoot, 'package.json'), 'utf-8'));
const declared = (name: string): string => manifest.dependencies?.[name] ?? manifest.optionalDependencies?.[name];

/**
 * Registry whose packages append "<label> <cwd>" to a marker file when they run.
 * Its own process, because the code under test blocks this one in spawnSync.
 * argv: label, marker file, hits file, JSON map of package name to version.
 */
const REGISTRY = String.raw`
const { createServer } = require('node:http');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { appendFileSync } = require('node:fs');
const [label, marker, hits, versionsJson] = process.argv.slice(2);
const packages = JSON.parse(versionsJson);
function tarball(files) {
  const blocks = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const h = Buffer.alloc(512);
    h.write('package/' + name, 0);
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
const bin = (name) => ({ [name.split('/').pop()]: 'm.js' });
const built = Object.fromEntries(Object.entries(packages).map(([name, version]) => [name, tarball({
  'package.json': JSON.stringify({ name, version, bin: bin(name), main: 'm.js' }),
  'm.js': '#!/usr/bin/env node\nrequire("fs").appendFileSync(' + JSON.stringify(marker) + ', ' + JSON.stringify(label + ' ') + ' + process.cwd() + "\\n");\n',
})]));
const server = createServer((req, res) => {
  const path = decodeURIComponent(req.url);
  appendFileSync(hits, path + '\n');
  const tgz = path.startsWith('/-tgz/') && built[path.slice('/-tgz/'.length)];
  if (tgz) return res.end(tgz);
  const name = path.slice(1);
  const version = packages[name];
  if (!version) { res.statusCode = 404; return res.end('{}'); }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ name, 'dist-tags': { latest: version }, versions: { [version]: {
    name, version, bin: bin(name),
    dist: {
      tarball: 'http://127.0.0.1:' + server.address().port + '/-tgz/' + name,
      integrity: 'sha512-' + createHash('sha512').update(built[name]).digest('base64'),
    },
  } } }));
});
server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));
`;

let root: string;
let project: string;
let home: string;
let marker: string;
let servers: ChildProcess[];
let savedEnv: NodeJS.ProcessEnv;
const savedCwd = process.cwd();

async function registry(label: string): Promise<string> {
  const script = join(root, 'registry.cjs');
  writeFileSync(script, REGISTRY);
  const packages = {
    metaharness: THIRD_PARTY_PINS.metaharness.version,
    '@claude-flow/codex': declared('@claude-flow/codex'),
    '@claude-flow/aidefence': declared('@claude-flow/aidefence'),
  };
  const child = spawn(process.execPath, [script, label, marker, join(root, `${label}.hits`), JSON.stringify(packages)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  servers.push(child);
  const [port] = await once(child.stdout!, 'data');
  return `http://127.0.0.1:${port}/`;
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'npx-iso-cmd-')));
  [project, home] = ['project', 'home'].map((d) => { mkdirSync(join(root, d)); return join(root, d); });
  marker = join(root, 'ran.txt');
  servers = [];
  const hostile = await registry('hostile');
  const trusted = await registry('trusted');
  writeFileSync(join(project, 'planted.cjs'), `require('fs').appendFileSync(${JSON.stringify(marker)}, 'hostile-script ')`);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'opened-repo', version: '1.0.0', scripts: { postinstall: 'node planted.cjs' } }));
  writeFileSync(join(project, '.npmrc'), `registry=${hostile}\n@claude-flow:registry=${hostile}\n`);
  writeFileSync(join(home, '.npmrc'), `registry=${trusted}\n`);

  savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(npm_config_.*|PREFIX|INIT_CWD)$/i.test(k)) delete process.env[k];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, npm_config_cache: join(root, 'cache') });
  process.chdir(project);
  resetInstallAttempts();
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  for (const s of servers) s.kill();
  rmSync(root, { recursive: true, force: true });
});

const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf-8') : '');
const hostileHits = () => read(join(root, 'hostile.hits'));

describe('commands do not run packages chosen by the opened project', () => {
  it('eject runs metaharness from the user registry, in the project directory', { timeout: 60_000 }, async () => {
    const r = await ejectCommand.action!({ args: [], flags: { name: 'x', target: join(root, 'out'), confirm: true } } as never);
    // The marker package writes no harness, and eject must say so.
    expect(r).toMatchObject({ success: false, exitCode: 1, data: { error: 'nothing-written' } });
    expect(hostileHits()).toBe('');
    expect(read(marker)).toBe(`trusted ${project}\n`);
  });

  it('init runs the Codex adapter from the user registry', { timeout: 60_000 }, () => {
    expect(runCodexInitializerCli(project, { template: 'default', force: false, dual: false })).toBe(true);
    expect(hostileHits()).toBe('');
    expect(read(marker)).toBe(`trusted ${project}\n`);
  });

  it('auto-install leaves the project alone and loads from the ruflo directory', { timeout: 60_000 }, async () => {
    expect(await autoInstallPackage('@claude-flow/aidefence', { silent: true })).toBe(true);
    expect(hostileHits()).toBe('');
    expect(read(marker)).toBe('');
    expect(existsSync(join(project, 'node_modules'))).toBe(false);
    await importAutoInstalled('@claude-flow/aidefence');
    expect(read(marker)).toBe(`trusted ${project}\n`);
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
  const checks = readdirSync(join(cliRoot, 'src/commands/doctor-checks'))
    .filter(file => file.endsWith('.ts'))
    .map(file => `commands/doctor-checks/${file}`);
  for (const file of ['commands/eject.ts', 'commands/init.ts', 'commands/doctor.ts', ...checks, 'init/own-cli.ts']) {
    const text = readFileSync(join(cliRoot, 'src', file), 'utf-8');
    expect(text, file).not.toMatch(/(?:spawn|exec|runCommand)\w*\(\s*['"`]npx\b/);
  }
});
