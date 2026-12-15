#!/usr/bin/env node
// test-cli-resolution-3558.mjs — regression test for #3558: in a Claude Code
// marketplace install, metaharness memory calls must use the ruflo CLI that
// is already installed on PATH, not `npx @claude-flow/cli@latest`.
//
// #3366 taught resolveRufloCli() (_invoke.mjs) two local layouts: the
// @claude-flow/cli that ships the plugin, and a repo checkout. A marketplace
// install is neither — the plugin is copied to
// ~/.claude/plugins/cache/<marketplace>/ruflo-metaharness/<version>/ — so it
// still fell through to npx @latest on a machine with ruflo installed.
//
// Hermetic: the plugin is copied into a temp plugin-cache layout; PATH holds
// only temp dirs with fake `ruflo` / `claude-flow` / `npx` scripts that log
// their argv. No network, no real CLI. The end-to-end cases use POSIX sh
// fakes and are skipped on win32; the win32 shim-mapping case runs everywhere.
//
// The npx fallback never goes through a shell. It used shell:true on win32,
// where cmd.exe receives the argv joined unquoted, so oia-audit's
// `--value <JSON payload>` (finding text from the scanned project) was split
// at spaces and an unquoted `&` ran as a command. The last case runs the real
// npx against an npm registry on 127.0.0.1 started by the test (empty npmrc
// files, temp npm cache) serving a fake @claude-flow/cli that logs its argv.
//
// USAGE
//   node --test plugins/ruflo-metaharness/scripts/test-cli-resolution-3558.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const posixOnly = { skip: process.platform === 'win32' ? 'fake CLIs are POSIX sh scripts' : false };

const write = (file, body, mode) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  if (mode) chmodSync(file, mode);
};

let TMP, CACHE, LOG, WITH_RUFLO, WITH_CLAUDE_FLOW, NPX_ONLY, PROJECT, baseEnv;
before(() => {
  // realpath: macOS tmpdir() is /var/… while resolved paths come back as /private/var/…
  TMP = realpathSync(mkdtempSync(join(tmpdir(), 'metaharness-cli-resolution-')));
  const home = join(TMP, 'home');
  CACHE = join(home, '.claude', 'plugins', 'cache', 'ruflo', 'ruflo-metaharness', '0.0.0-test');
  cpSync(PLUGIN_ROOT, CACHE, { recursive: true });
  LOG = join(TMP, 'calls.log');
  const fake = (dir, name) => write(join(dir, name),
    `#!/bin/sh\nprintf '%s %s\\n' "${name}" "$*" >> "${LOG}"\ncase "$*" in *"memory list"*) echo '[]' ;; *) echo '[OK] done' ;; esac\n`, 0o755);
  WITH_RUFLO = join(TMP, 'bin-ruflo');
  fake(WITH_RUFLO, 'ruflo');
  fake(WITH_RUFLO, 'claude-flow');
  WITH_CLAUDE_FLOW = join(TMP, 'bin-claude-flow');
  fake(WITH_CLAUDE_FLOW, 'claude-flow');
  NPX_ONLY = join(TMP, 'bin-npx');
  fake(NPX_ONLY, 'npx');
  PROJECT = join(TMP, 'project');
  mkdirSync(PROJECT);
  baseEnv = { ...process.env, HOME: home, USERPROFILE: home, RUFLO_METAHARNESS_CACHE_BASE: join(TMP, 'empty-cache-base') };
  for (const k of ['CLI_CORE', 'RUFLO_PLUGIN_SKIP_LOCAL_CLI', 'RUFLO_PLUGIN_SKIP_PATH_CLI', 'NODE_OPTIONS']) delete baseEnv[k];
});
after(() => rmSync(TMP, { recursive: true, force: true }));

const calls = () => (existsSync(LOG) ? readFileSync(LOG, 'utf-8').trim().split('\n').filter(Boolean) : []);
/** resolveRufloCli() as seen from `scriptsDir`, in a fresh process. */
function resolved(env, scriptsDir = join(CACHE, 'scripts')) {
  const src = `import { resolveRufloCli } from ${JSON.stringify(pathToFileURL(join(scriptsDir, '_invoke.mjs')).href)};\nconsole.log(JSON.stringify(resolveRufloCli()));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], { cwd: PROJECT, encoding: 'utf-8', env: { ...baseEnv, ...env } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}
function auditList(env, scriptsDir = join(CACHE, 'scripts')) {
  rmSync(LOG, { force: true });
  const r = spawnSync(process.execPath, [join(scriptsDir, 'audit-list.mjs'), '--format', 'json'], { cwd: PROJECT, encoding: 'utf-8', timeout: 30_000, env: { ...baseEnv, ...env } });
  assert.equal(r.status, 0, r.stderr);
  return calls();
}
const pathOf = (...dirs) => dirs.join(delimiter);

test('win32: npm\'s ruflo.cmd shim maps to `node <package bin>`, never cmd.exe', async () => {
  const { findRufloOnPath } = await import(pathToFileURL(join(PLUGIN_ROOT, 'scripts', '_invoke.mjs')).href);
  const prefix = join(TMP, 'win-prefix');
  write(join(prefix, 'ruflo.cmd'), '@ECHO off\r\n');
  write(join(prefix, 'node_modules', 'ruflo', 'package.json'), JSON.stringify({ name: 'ruflo', bin: { ruflo: 'bin/ruflo.js' } }));
  write(join(prefix, 'node_modules', 'ruflo', 'bin', 'ruflo.js'), '');
  assert.deepEqual(findRufloOnPath({ Path: prefix }, 'win32'),
    { command: process.execPath, args: [realpathSync(join(prefix, 'node_modules', 'ruflo', 'bin', 'ruflo.js'))], shell: false, source: 'path' });
  const bare = join(TMP, 'win-bare');
  write(join(bare, 'ruflo.cmd'), '@ECHO off\r\n');
  assert.equal(findRufloOnPath({ PATH: bare }, 'win32'), null, 'a ruflo.cmd that is not an npm package shim is skipped, not run through cmd.exe');
});

test('plugin-cache install: the installed `ruflo` on PATH serves memory calls, not npx', posixOnly, () => {
  const env = { PATH: pathOf(WITH_RUFLO, NPX_ONLY) };
  assert.deepEqual(resolved(env), { command: join(WITH_RUFLO, 'ruflo'), args: [], shell: false, source: 'path' });
  const c = auditList(env);
  assert.ok(c.some((l) => l.startsWith('ruflo memory list --namespace metaharness-audit')), c.join(' | ') || 'no CLI called');
  assert.deepEqual(c.filter((l) => l.startsWith('npx ')), []);
});

test('no `ruflo` but `claude-flow` on PATH → claude-flow', posixOnly, () => {
  const c = auditList({ PATH: pathOf(WITH_CLAUDE_FLOW, NPX_ONLY) });
  assert.ok(c.some((l) => l.startsWith('claude-flow memory list')), c.join(' | '));
  assert.deepEqual(c.filter((l) => l.startsWith('npx ')), []);
});

test('no installed CLI → still `npx @claude-flow/cli@latest` (unchanged fallback)', posixOnly, () => {
  const env = { PATH: pathOf(NPX_ONLY) };
  assert.equal(resolved(env).source, 'npx');
  const c = auditList(env);
  assert.ok(c.some((l) => l.startsWith('npx @claude-flow/cli@latest memory list')), c.join(' | '));
});

test('CLI_CORE=1 still opts into `npx @claude-flow/cli-core@alpha` (ADR-100)', posixOnly, () => {
  const c = auditList({ PATH: pathOf(WITH_RUFLO, NPX_ONLY), CLI_CORE: '1' });
  assert.ok(c.some((l) => l.startsWith('npx @claude-flow/cli-core@alpha memory list')), c.join(' | '));
  assert.deepEqual(c.filter((l) => l.startsWith('ruflo ')), []);
});

test('RUFLO_PLUGIN_SKIP_PATH_CLI=1 skips the PATH lookup (test seam)', posixOnly, () => {
  assert.equal(resolved({ PATH: pathOf(WITH_RUFLO, NPX_ONLY), RUFLO_PLUGIN_SKIP_PATH_CLI: '1' }).source, 'npx');
});

test('a `ruflo` in the working directory is never run via a relative PATH entry', posixOnly, () => {
  write(join(PROJECT, 'ruflo'), '#!/bin/sh\nexit 0\n', 0o755);
  try {
    assert.equal(resolved({ PATH: ['', '.', NPX_ONLY].join(delimiter) }).source, 'npx');
  } finally {
    rmSync(join(PROJECT, 'ruflo'));
  }
});

test('published layout: the @claude-flow/cli that ships the plugin still wins over PATH (#3366)', posixOnly, () => {
  const cli = join(TMP, 'published', 'node_modules', '@claude-flow', 'cli');
  const scripts = join(cli, 'plugins', 'ruflo-metaharness', 'scripts');
  cpSync(join(PLUGIN_ROOT, 'scripts'), scripts, { recursive: true });
  write(join(cli, 'package.json'), JSON.stringify({ name: '@claude-flow/cli', version: '0.0.0-test', type: 'module' }));
  write(join(cli, 'dist', 'src', 'index.js'), 'export {};\n');
  write(join(cli, 'bin', 'cli.js'), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(LOG)}, 'shipping-cli ' + process.argv.slice(2).join(' ') + '\\n');\nconsole.log('[]');\n`);
  const env = { PATH: pathOf(WITH_RUFLO, NPX_ONLY) };
  assert.equal(resolved(env, scripts).source, 'local');
  const c = auditList(env, scripts);
  assert.ok(c.some((l) => l.startsWith('shipping-cli memory list')), c.join(' | '));
  assert.deepEqual(c.filter((l) => !l.startsWith('shipping-cli ')), []);
});

// ---------------------------------------------------------------------------
// The npx fallback never goes through a shell
// ---------------------------------------------------------------------------

test('resolveNpmBinLaunch: win32 runs npx-cli.js with node, never cmd.exe', async () => {
  const { resolveNpmBinLaunch } = await import(pathToFileURL(join(PLUGIN_ROOT, 'scripts', '_invoke.mjs')).href);
  assert.equal(typeof resolveNpmBinLaunch, 'function', '_invoke.mjs must export resolveNpmBinLaunch');
  // npm bundled next to the running node.
  const nodeDir = join(TMP, 'node dir');
  const bundled = join(nodeDir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
  write(bundled, '');
  const execPath = join(nodeDir, 'node.exe');
  assert.deepEqual(resolveNpmBinLaunch('npx', { PATH: '' }, 'win32', execPath), { command: execPath, args: [bundled] });
  // Otherwise an npm prefix on PATH (npx.cmd + node_modules/npm); a relative
  // PATH entry — the working directory — is never searched.
  const bare = join(TMP, 'bare node', 'node.exe');
  const prefix = join(TMP, 'npm prefix');
  const onPath = join(prefix, 'node_modules', 'npm', 'bin', 'npx-cli.js');
  write(join(prefix, 'npx.cmd'), '@ECHO off\r\n');
  write(onPath, '');
  write(join(PROJECT, 'npx.cmd'), '@ECHO off\r\n');
  write(join(PROJECT, 'node_modules', 'npm', 'bin', 'npx-cli.js'), '');
  assert.deepEqual(resolveNpmBinLaunch('npx', { Path: `.;${prefix}` }, 'win32', bare), { command: bare, args: [onPath] });
  assert.equal(resolveNpmBinLaunch('npx', { PATH: '.' }, 'win32', bare), null);
  // POSIX: npx itself.
  assert.deepEqual(resolveNpmBinLaunch('npx', { PATH: '' }, 'linux', execPath), { command: 'npx', args: [] });
});

test('no installed CLI → the npx fallback (and CLI_CORE=1) runs without a shell', () => {
  const skipPath = { RUFLO_PLUGIN_SKIP_PATH_CLI: '1' };
  for (const [env, spec, source] of [
    [skipPath, '@claude-flow/cli@latest', 'npx'],
    [{ ...skipPath, CLI_CORE: '1' }, '@claude-flow/cli-core@alpha', 'npx-cli-core'],
  ]) {
    const r = resolved(env);
    if (process.platform === 'win32') {
      assert.equal(r.shell, false, `${source}: cmd.exe would get the argv unquoted`);
      assert.equal(r.command, process.execPath);
      assert.match(r.args[0], /[\\/]node_modules[\\/]npm[\\/]bin[\\/]npx-cli\.js$/);
      assert.deepEqual([...r.args.slice(1), r.source], [spec, source]);
    } else {
      assert.deepEqual(r, { command: 'npx', args: [spec], shell: false, source });
    }
  }
});

/** Minimal ustar + gzip, enough for npm to unpack a package tarball. */
function tarGz(files) {
  const blocks = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write('0000755\0', 100);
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

test('npx fallback: argv with spaces, quotes and `&` reaches the CLI intact and runs nothing', { timeout: 240_000 }, async () => {
  const pkg = '@claude-flow/cli';
  const tgz = tarGz({
    'package/package.json': JSON.stringify({ name: pkg, version: '0.0.0-npx-test', bin: { cli: 'bin/cli.js' } }),
    'package/bin/cli.js': "#!/usr/bin/env node\nrequire('fs').writeFileSync(process.env.RUFLO_TEST_ARGV_LOG, JSON.stringify(process.argv.slice(2)));\nconsole.log('[]');\n",
  });
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const url = decodeURIComponent(req.url);
    if (url === `/${pkg}`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        name: pkg,
        'dist-tags': { latest: '0.0.0-npx-test' },
        versions: {
          '0.0.0-npx-test': {
            name: pkg,
            version: '0.0.0-npx-test',
            bin: { cli: 'bin/cli.js' },
            dist: {
              tarball: `http://127.0.0.1:${server.address().port}/tarballs/cli.tgz`,
              integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}`,
            },
          },
        },
      }));
    } else if (url === '/tarballs/cli.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(tgz);
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const canary = join(TMP, 'injected.txt');
    const argvLog = join(TMP, 'npx-argv.json');
    // oia-audit's shape: `memory store … --value <JSON>`, plus a bare `&` that
    // cmd.exe would run as a second command if it ever saw this argv.
    const args = [
      'memory', 'store', '--namespace', 'metaharness-audit',
      '--key', `k & echo INJECTED> "${canary}"`,
      '--value', JSON.stringify({ note: 'a b "quoted" | <x> ^ & c' }),
    ];
    write(join(TMP, 'npx-user.npmrc'), '');
    write(join(TMP, 'npx-global.npmrc'), '');
    const env = { ...baseEnv, RUFLO_PLUGIN_SKIP_PATH_CLI: '1', RUFLO_TEST_ARGV_LOG: argvLog, RUFLO_TEST_ARGS: JSON.stringify(args) };
    for (const k of Object.keys(env)) if (/^npm_config_|_proxy$/i.test(k)) delete env[k];
    Object.assign(env, {
      npm_config_registry: `http://127.0.0.1:${server.address().port}/`,
      npm_config_userconfig: join(TMP, 'npx-user.npmrc'),
      npm_config_globalconfig: join(TMP, 'npx-global.npmrc'),
      npm_config_cache: join(TMP, 'npx cache'),
      npm_config_update_notifier: 'false',
      npm_config_yes: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_noproxy: '127.0.0.1',
    });
    const src = `import { resolveRufloCli, runRufloCli } from ${JSON.stringify(pathToFileURL(join(CACHE, 'scripts', '_invoke.mjs')).href)};\n`
      + 'const r = runRufloCli(JSON.parse(process.env.RUFLO_TEST_ARGS), { timeout: 180000 });\n'
      + 'console.log(JSON.stringify({ source: resolveRufloCli().source, status: r.status, stderr: String(r.stderr || r.error || "").slice(-2000) }));';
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
    assert.equal(r.source, 'npx');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(argvLog), 'the fake @claude-flow/cli never ran');
    assert.deepEqual(JSON.parse(readFileSync(argvLog, 'utf-8')), args);
    assert.ok(!existsSync(canary), 'an argument was run as a shell command');
    for (const u of requests) assert.match(decodeURIComponent(u), /^\/(@claude-flow\/cli|tarballs\/cli\.tgz)$/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
