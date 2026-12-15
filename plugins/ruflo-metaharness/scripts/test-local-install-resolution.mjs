#!/usr/bin/env node
// test-local-install-resolution.mjs — regression tests for the two ways a
// Windows ruflo checkout ended up with every darwin / metaharness tool
// degraded (`metaharness-darwin-not-available`):
//
//   1. ensureCachedInstall() ran `npm install --prefix <cacheDir>` through
//      cmd.exe (shell:true on win32). Node hands cmd.exe the argv joined
//      unquoted, so a cache dir under a HOME with a space
//      (`C:\Users\First Last\.ruflo\darwin-cache-0.16.0`) reached npm as two
//      arguments and the install failed (EPERM mkdir 'C:\Users\First').
//   2. findLocalPackageDir(pkg, pin, { fromCwd: false }) walked up from the
//      plugin scripts dir only. In a repo checkout the CLI that ships the
//      plugin keeps its dependencies in v3/@claude-flow/cli/node_modules
//      (pnpm), which is not on that walk, so the copies already installed
//      were never used and every call fell through to the cache install.
//
// Hermetic: the install in test 1 is served by an npm registry on 127.0.0.1
// started by this test, with empty user/global npmrc files, a temp npm cache
// and npm's debug log written to a temp dir that the test reads to prove no
// request left 127.0.0.1. Every other test runs npm offline against an
// unreachable registry, so a regression that falls back to the cache install
// fails instead of downloading anything.
//
// USAGE
//   node --test plugins/ruflo-metaharness/scripts/test-local-install-resolution.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const INVOKE_URL = pathToFileURL(join(SCRIPTS_DIR, '_invoke.mjs')).href;
const PROBE = '@ruflo-test/probe';

const write = (file, body) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
};

let TMP, PROJECT, baseEnv;
before(() => {
  TMP = realpathSync(mkdtempSync(join(tmpdir(), 'metaharness-install-resolution-')));
  // npm refuses one file as both the user and the global config.
  write(join(TMP, 'user.npmrc'), '');
  write(join(TMP, 'global.npmrc'), '');
  // The tool's cwd. It carries its own copy of the probe that satisfies the
  // pin: with fromCwd:false it must never be the one picked.
  PROJECT = join(TMP, 'project');
  write(join(PROJECT, 'node_modules', '@ruflo-test', 'probe', 'package.json'), JSON.stringify({ name: PROBE, version: '1.0.5', type: 'module' }));
  write(join(PROJECT, 'node_modules', '@ruflo-test', 'probe', 'dist', 'lib.js'), "export const from = 'project-cwd';\n");
  baseEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    const lk = k.toLowerCase();
    if (lk.startsWith('npm_config_') || lk.endsWith('_proxy') || lk.startsWith('ruflo_') || lk === 'node_options') continue;
    baseEnv[k] = v;
  }
  Object.assign(baseEnv, {
    npm_config_userconfig: join(TMP, 'user.npmrc'),
    npm_config_globalconfig: join(TMP, 'global.npmrc'),
    npm_config_cache: join(TMP, 'npm cache'),
    npm_config_logs_dir: join(TMP, 'npm logs'),
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_noproxy: '127.0.0.1',
  });
});
after(() => rmSync(TMP, { recursive: true, force: true }));

/** No-network env: a fallback to the cache install fails offline instead of fetching. */
const offlineEnv = () => ({
  ...baseEnv,
  npm_config_offline: 'true',
  npm_config_registry: 'http://127.0.0.1:9/',
  RUFLO_METAHARNESS_CACHE_BASE: join(TMP, 'offline-cache-base'),
});

/** Run `body` (an ES module that can use `inv.*`) against the _invoke.mjs in `scriptsDir`; last stdout line is JSON. */
function inChild(scriptsDir, body, env = offlineEnv()) {
  const src = `import * as inv from ${JSON.stringify(pathToFileURL(join(scriptsDir, '_invoke.mjs')).href)};\n${body}`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], { cwd: PROJECT, encoding: 'utf-8', env, timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

/**
 * A ruflo repo checkout: this _invoke.mjs at plugins/ruflo-metaharness/scripts,
 * the CLI package at v3/@claude-flow/cli, and the probe installed the way pnpm
 * does it — the real copy under v3/node_modules/.pnpm, linked (a junction on
 * Windows) from the CLI's node_modules.
 */
function makeCheckout(name, { cliName = '@claude-flow/cli', probeVersion = '1.0.0' } = {}) {
  const root = join(TMP, name);
  const scripts = join(root, 'plugins', 'ruflo-metaharness', 'scripts');
  mkdirSync(scripts, { recursive: true });
  cpSync(join(SCRIPTS_DIR, '_invoke.mjs'), join(scripts, '_invoke.mjs'));
  const cli = join(root, 'v3', '@claude-flow', 'cli');
  write(join(cli, 'package.json'), JSON.stringify({ name: cliName, version: '0.0.0-test' }));
  const real = join(root, 'v3', 'node_modules', '.pnpm', `@ruflo-test+probe@${probeVersion}`, 'node_modules', '@ruflo-test', 'probe');
  write(join(real, 'package.json'), JSON.stringify({ name: PROBE, version: probeVersion, type: 'module' }));
  write(join(real, 'dist', 'lib.js'), "export const from = 'checkout-cli';\n");
  const linked = join(cli, 'node_modules', '@ruflo-test', 'probe');
  mkdirSync(dirname(linked), { recursive: true });
  symlinkSync(real, linked, 'junction');
  return { scripts, linked, real };
}

// ---------------------------------------------------------------------------
// Bug 1 — the cache install must survive a cache dir with a space in it
// ---------------------------------------------------------------------------

test('resolveNpmBinLaunch(\'npm\'): win32 runs npm-cli.js with node, never cmd.exe', async () => {
  const { resolveNpmBinLaunch } = await import(INVOKE_URL);
  assert.equal(typeof resolveNpmBinLaunch, 'function', '_invoke.mjs must export resolveNpmBinLaunch');
  const resolveNpmLaunch = (...a) => resolveNpmBinLaunch('npm', ...a);

  // npm bundled next to the running node.
  const nodeDir = join(TMP, 'node dir');
  const bundled = join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  write(bundled, '');
  const execPath = join(nodeDir, 'node.exe');
  assert.deepEqual(resolveNpmLaunch({ PATH: '' }, 'win32', execPath), { command: execPath, args: [bundled] });

  // Otherwise an npm prefix on PATH (npm.cmd + node_modules/npm); relative
  // PATH entries — the current directory — are never searched.
  const bare = join(TMP, 'bare node', 'node.exe');
  const prefix = join(TMP, 'npm prefix');
  const onPath = join(prefix, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  write(join(prefix, 'npm.cmd'), '@ECHO off\r\n');
  write(onPath, '');
  write(join(PROJECT, 'npm.cmd'), '@ECHO off\r\n');
  write(join(PROJECT, 'node_modules', 'npm', 'bin', 'npm-cli.js'), '');
  assert.deepEqual(resolveNpmLaunch({ Path: `.;${prefix}` }, 'win32', bare), { command: bare, args: [onPath] });
  assert.equal(resolveNpmLaunch({ PATH: '.' }, 'win32', bare), null);

  // POSIX: npm itself (unchanged).
  assert.deepEqual(resolveNpmLaunch({ PATH: '' }, 'linux', execPath), { command: 'npm', args: [] });
});

/** Minimal ustar + gzip, enough for npm to unpack a package tarball. */
function tarGz(files) {
  const blocks = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136);
    h.write('        ', 148);
    h.write('0', 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

test('ensureCachedInstall installs into a cache dir whose path contains a space', { timeout: 240_000 }, async () => {
  const pkg = '@ruflo-test/space-probe';
  const tgz = tarGz({
    'package/package.json': JSON.stringify({ name: pkg, version: '1.0.0' }),
    'package/index.js': 'module.exports = 1;\n',
  });
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const url = decodeURIComponent(req.url);
    const base = `http://127.0.0.1:${server.address().port}`;
    if (url === `/${pkg}`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        name: pkg,
        'dist-tags': { latest: '1.0.0' },
        versions: {
          '1.0.0': {
            name: pkg,
            version: '1.0.0',
            dist: {
              tarball: `${base}/tarballs/space-probe-1.0.0.tgz`,
              integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}`,
            },
          },
        },
      }));
    } else if (url === '/tarballs/space-probe-1.0.0.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(tgz);
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const cacheBase = join(TMP, 'home with space', '.ruflo');
    const env = {
      ...baseEnv,
      npm_config_registry: `http://127.0.0.1:${server.address().port}/`,
      RUFLO_METAHARNESS_CACHE_BASE: cacheBase,
    };
    const src = `import { ensureCachedInstall } from ${JSON.stringify(INVOKE_URL)};\n`
      + `console.log(JSON.stringify(ensureCachedInstall({ pkg: ${JSON.stringify(pkg)}, pinVersion: '~1.0.0', timeoutMs: 180000 })));`;
    // Async spawn: this process has to keep serving the registry meanwhile.
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', src], { cwd: PROJECT, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(out.code, 0, out.stderr);
    const r = JSON.parse(out.stdout.trim().split('\n').pop());
    assert.equal(r.ok, true, `install failed:\n${r.stderr}\n${r.stdout}`);
    assert.equal(r.cacheDir, join(cacheBase, 'space-probe-cache-1.0.0'));
    assert.equal(JSON.parse(readFileSync(join(r.pkgDir, 'package.json'), 'utf-8')).version, '1.0.0');
    assert.ok(!existsSync(join(TMP, 'home')), 'the prefix was split at the space');
    for (const u of requests) assert.match(decodeURIComponent(u), /^\/(@ruflo-test\/space-probe|tarballs\/space-probe-1\.0\.0\.tgz)$/);

    const logDir = join(TMP, 'npm logs');
    const fetched = (existsSync(logDir) ? readdirSync(logDir) : [])
      .flatMap((f) => readFileSync(join(logDir, f), 'utf-8').split('\n'))
      .filter((l) => /\bhttp fetch\b/.test(l));
    assert.ok(fetched.length > 0, 'npm debug log has no `http fetch` lines to check');
    for (const l of fetched) assert.match(l, /http:\/\/127\.0\.0\.1:\d+\//, `npm fetched outside the test registry: ${l}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------------------
// Bug 2 — a repo checkout must find the copy the CLI already installed
// ---------------------------------------------------------------------------

test('findLocalPackageDir(fromCwd:false) finds the copy in the checkout CLI\'s node_modules (pnpm layout)', () => {
  const { scripts, linked, real } = makeCheckout('checkout');
  const got = inChild(scripts, `console.log(JSON.stringify(inv.findLocalPackageDir(${JSON.stringify(PROBE)}, '~1.0.0', { fromCwd: false })));`);
  assert.equal(typeof got, 'string', 'the installed copy was not found');
  assert.equal(got, linked);
  assert.equal(realpathSync.native(got), realpathSync.native(real));
});

test('findLocalPackageDir(fromCwd:false) still ignores the cwd, a stale copy and a non-CLI sibling', () => {
  const find = `console.log(JSON.stringify(inv.findLocalPackageDir(${JSON.stringify(PROBE)}, '~1.0.0', { fromCwd: false })));`;
  // v3/@claude-flow/cli exists but is not the ruflo CLI: its node_modules is not ruflo's tree.
  const impostor = makeCheckout('impostor', { cliName: 'not-the-cli' });
  assert.equal(inChild(impostor.scripts, find), null);
  // The CLI's copy misses the pin: skipped, and the cwd copy (1.0.5) is still not used.
  const stale = makeCheckout('stale', { probeVersion: '0.9.0' });
  assert.equal(inChild(stale.scripts, find), null);
  // The seam that disables local resolution covers the checkout CLI too.
  const seam = makeCheckout('seam');
  assert.equal(inChild(seam.scripts, find, { ...offlineEnv(), RUFLO_METAHARNESS_SKIP_LOCAL: '1' }), null);
});

test('importOptionalLibrary imports the checkout CLI\'s copy instead of installing one', () => {
  const { scripts } = makeCheckout('library');
  const got = inChild(scripts, [
    `const mod = await inv.importOptionalLibrary({ specifier: '${PROBE}/dist/lib.js', pkg: '${PROBE}', pinVersion: '~1.0.0', entryRelPath: 'dist/lib.js' });`,
    'console.log(JSON.stringify(mod ? mod.from : null));',
  ].join('\n'));
  assert.equal(got, 'checkout-cli');
  assert.ok(!existsSync(join(TMP, 'offline-cache-base', 'probe-cache-1.0.0')), 'a cache install was attempted');
});
