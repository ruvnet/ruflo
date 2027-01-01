/**
 * Regression tests for #5156 (`ruflo-federation` CLI lifecycle, config wiring,
 * key persistence, service container, help/validation, and `serve` command).
 */

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { AgentFederationPlugin } from '../../src/plugin.js';
import { makeContext } from '../../src/bin.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_BIN = join(PACKAGE_ROOT, 'dist', 'bin.js');

// These tests run the compiled CLI. CI runs vitest without building each
// package first, so compile it here when dist/bin.js is missing.
beforeAll(() => {
  if (existsSync(DIST_BIN)) return;
  const tsc = createRequire(join(PACKAGE_ROOT, 'package.json')).resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc, '-p', PACKAGE_ROOT], { cwd: PACKAGE_ROOT, stdio: 'inherit' });
}, 180_000);

const tempDirs: string[] = [];
const childProcesses: ChildProcess[] = [];

function makeTempWorkDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ruflo-fed-5156-'));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate ephemeral port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

function canConnectTcp(host: string, port: number): Promise<boolean> {
  return new Promise((resolveConn) => {
    const socket = createConnection({ host, port });
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      resolveConn(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolveConn(false);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolveConn(false);
    });
  });
}

afterEach(async () => {
  for (const child of childProcesses.splice(0)) {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('#5156 ruflo-federation CLI & listener wiring', () => {
  it('--help and subcommand --help exit 0 without creating keys or running the subcommand', () => {
    const cwd = makeTempWorkDir();

    const topOut = execFileSync(process.execPath, [DIST_BIN, '--help'], { cwd, encoding: 'utf8' });
    expect(topOut).toContain('serve');
    expect(topOut).toContain('FEDERATION_NODE_ID');
    expect(existsSync(join(cwd, '.claude-flow'))).toBe(false);

    const initOut = execFileSync(process.execPath, [DIST_BIN, 'init', '--help'], { cwd, encoding: 'utf8' });
    expect(initOut).toContain('Usage: ruflo-federation init');
    expect(initOut).toContain('--endpoint');
    expect(initOut).not.toContain('Federation initialized');
    expect(existsSync(join(cwd, '.claude-flow'))).toBe(false);
  });

  it('enforces required options before initialization (init without --endpoint fails cleanly)', () => {
    const cwd = makeTempWorkDir();

    let status = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [DIST_BIN, 'init'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err: any) {
      status = err.status ?? 1;
      stderr = String(err.stderr ?? '');
    }

    expect(status).toBe(1);
    expect(stderr).toContain('--endpoint');
    expect(existsSync(join(cwd, '.claude-flow'))).toBe(false);
  });

  it('reuses key-<nodeId>.json across invocations when --node-id is provided', () => {
    const cwd = makeTempWorkDir();

    const out1 = execFileSync(
      process.execPath,
      [DIST_BIN, 'init', '--endpoint', 'ws://127.0.0.1:8443', '--node-id', 'node-alpha'],
      { cwd, encoding: 'utf8' },
    );
    expect(out1).toContain('Federation initialized: node-alpha at ws://127.0.0.1:8443');

    const keyDir = join(cwd, '.claude-flow', 'federation');
    const filesAfterFirst = readdirSync(keyDir);
    expect(filesAfterFirst).toEqual(['key-node-alpha.json']);
    const firstKey = JSON.parse(readFileSync(join(keyDir, 'key-node-alpha.json'), 'utf8'));

    const out2 = execFileSync(
      process.execPath,
      [DIST_BIN, 'init', '--endpoint', 'ws://127.0.0.1:8443', '--node-id', 'node-alpha'],
      { cwd, encoding: 'utf8' },
    );
    expect(out2).toContain('Federation initialized: node-alpha at ws://127.0.0.1:8443');

    const filesAfterSecond = readdirSync(keyDir);
    expect(filesAfterSecond).toEqual(['key-node-alpha.json']);
    const secondKey = JSON.parse(readFileSync(join(keyDir, 'key-node-alpha.json'), 'utf8'));
    expect(secondKey.publicKey).toBe(firstKey.publicKey);
    expect(secondKey.privateKey).toBe(firstKey.privateKey);
  });

  it('wires a real service container so `ruflo-federation audit` succeeds', () => {
    const cwd = makeTempWorkDir();
    const out = execFileSync(process.execPath, [DIST_BIN, 'audit'], { cwd, encoding: 'utf8' });
    expect(JSON.parse(out)).toEqual([]);
  });

  it('plugin.initialize honors bindHost/bindPort aliases as well as host/port', async () => {
    const cwd = makeTempWorkDir();
    const prevCwd = process.cwd();
    const port = await getFreePort();
    process.chdir(cwd);

    const plugin = new AgentFederationPlugin();
    const context = makeContext({ nodeId: 'bind-alias-node' });
    delete context.config['host'];
    delete context.config['port'];
    context.config['bindHost'] = '127.0.0.1';
    context.config['bindPort'] = port;

    try {
      await plugin.initialize(context);
      const reachable = await canConnectTcp('127.0.0.1', port);
      expect(reachable).toBe(true);
    } finally {
      await plugin.shutdown();
      process.chdir(prevCwd);
    }
  });

  it('`ruflo-federation serve` binds a live TCP listener and exits cleanly on SIGTERM', async () => {
    const cwd = makeTempWorkDir();
    const port = await getFreePort();

    const child = spawn(
      process.execPath,
      [DIST_BIN, 'serve', '--node-id', 'node-srv', '--host', '127.0.0.1', '--port', String(port)],
      { cwd, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    childProcesses.push(child);

    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr!.on('data', (chunk) => { stderr += String(chunk); });

    const deadline = Date.now() + 5_000;
    while (!stdout.includes('Federation node serving:') && Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`serve exited early (${child.exitCode}): stdout=${stdout} stderr=${stderr}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(stdout).toContain(`Federation node serving: node-srv at ws://127.0.0.1:${port} (listening on 127.0.0.1:${port})`);
    expect(await canConnectTcp('127.0.0.1', port)).toBe(true);

    const exited = new Promise<number | null>((resolveExit) => child.once('exit', (code) => resolveExit(code)));
    child.kill('SIGTERM');
    const exitCode = await exited;
    expect(exitCode).toBe(0);
  }, 15_000);
});
