/**
 * phone_* MCP tools: input validation at the boundary, lazy loading of the
 * opt-in package, and output whitelisting. The package API is mocked; a stub
 * install in a temp prefix makes it "installed". npm never runs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { phoneTools } from '../src/mcp-tools/phone-tools.js';
import { phoneHostDeps, PREFIX_ENV } from '../src/phone/phone-host.js';
import { listMCPTools } from '../src/mcp-client.js';

type Result = { success: boolean } & Record<string, any>;
const saved = { ...phoneHostDeps };
let prefix: string;
let api: Record<string, ReturnType<typeof vi.fn>>;

const tool = (name: string) => {
  const t = phoneTools.find((x) => x.name === name);
  if (!t) throw new Error(`missing ${name}`);
  return (input: Record<string, unknown> = {}) => t.handler(input) as Promise<Result>;
};

function install(): void {
  const pkg = path.join(prefix, 'node_modules', '@claude-flow', 'phone-host');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(pkg, 'src'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"version":"1.0.0"}');
  fs.writeFileSync(path.join(pkg, 'bin', 'ruflo-phone.mjs'), '');
  fs.writeFileSync(path.join(pkg, 'src', 'index.mjs'), '');
}

beforeEach(() => {
  prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-tools-test-'));
  phoneHostDeps.env = { [PREFIX_ENV]: prefix };
  api = {
    daemonStatus: vi.fn(async () => ({ running: true, endpoint: 'https://100.64.0.1:8789', full: true, logFile: '/l', pairingUrl: 'https://x/pair?c=1' })),
    startDaemon: vi.fn(async () => ({ running: true, full: false, token: 'T' })),
    stopDaemon: vi.fn(async () => ({ stopped: true })),
    pairDevice: vi.fn(async () => ({
      deviceId: 'dev_abcdefgh12', access: 'full', expiresAt: 'z', shownIn: 'window',
      code: '123-456', url: 'https://host/pair?code=123-456', qr: 'QRDATA', pairingLink: 'ruflo://pair?c=1',
    })),
    listDevices: vi.fn(async () => [{ deviceId: 'dev_abcdefgh12', name: 'P', access: 'read', pending: false, lastSeenAt: null, secret: 'S' }]),
    revokeDevice: vi.fn(async () => ({ revoked: true })),
  };
  phoneHostDeps.importEntry = vi.fn(async () => api as never);
  phoneHostDeps.runNpmCaptured = vi.fn(async () => ({ exitCode: 0, stderr: '' }));
});

afterEach(() => {
  Object.assign(phoneHostDeps, saved);
  fs.rmSync(prefix, { recursive: true, force: true });
});

describe('phone tools — registration', () => {
  it('registers all six tools in the CLI registry with full-access warnings', () => {
    const names = new Set(listMCPTools().map((t) => t.name));
    for (const n of ['phone_status', 'phone_setup', 'phone_daemon', 'phone_pair', 'phone_devices', 'phone_revoke']) {
      expect(names.has(n)).toBe(true);
      expect(phoneTools.find((t) => t.name === n)!.description).toMatch(/run any command on this computer as the user/i);
    }
  });

  it('is callable through callMCPTool (the server path)', async () => {
    const { callMCPTool } = await import('../src/mcp-client.js');
    const r = await callMCPTool<Result>('phone_status', {});
    expect(r).toMatchObject({ success: true, installed: false });
    const bad = await callMCPTool<Result>('phone_revoke', { deviceId: 'nope' });
    expect(bad).toMatchObject({ success: false });
  });
});

describe('phone tools — not installed', () => {
  it('every package-backed tool tells the caller to run phone_setup, and never imports', async () => {
    for (const [name, input] of [['phone_daemon', { action: 'status' }], ['phone_pair', { name: 'P' }], ['phone_devices', {}], ['phone_revoke', { deviceId: 'dev_abcdefgh12' }]] as const) {
      const r = await tool(name)(input);
      expect(r).toMatchObject({ success: false, code: 'not_installed' });
      expect(r.error).toContain('phone_setup');
    }
    expect(phoneHostDeps.importEntry).not.toHaveBeenCalled();
    expect(await tool('phone_status')()).toMatchObject({ success: true, installed: false, daemon: null });
  });

  it('phone_setup runs npm captured and reports the command', async () => {
    phoneHostDeps.runNpmCaptured = vi.fn(async () => { install(); return { exitCode: 0 }; });
    const r = await tool('phone_setup')({ version: '1.0.0' });
    expect(r).toMatchObject({ success: true, installed: true, version: '1.0.0' });
    expect(r.command).toBe(`npm install --prefix ${prefix} --no-audit --no-fund @claude-flow/phone-host@1.0.0`);
    // Installed in the same process: the next call loads it (nothing stale was cached).
    expect(await tool('phone_devices')()).toMatchObject({ success: true });
  });

  it('phone_setup rejects a bad version and reports npm failure', async () => {
    expect(await tool('phone_setup')({ version: '1.0.0; rm -rf ~' })).toMatchObject({ success: false });
    expect(phoneHostDeps.runNpmCaptured).not.toHaveBeenCalled();
    phoneHostDeps.runNpmCaptured = vi.fn(async () => ({ exitCode: 1, stderr: 'E404' }));
    expect(await tool('phone_setup')()).toMatchObject({ success: false, exitCode: 1, stderrTail: 'E404' });
  });
});

describe('phone tools — validation', () => {
  beforeEach(install);

  it('phone_pair validates name, access, apps and show (terminal is refused)', async () => {
    const pair = tool('phone_pair');
    for (const bad of [{ name: '' }, { name: 'x'.repeat(65) }, { name: 'a\nb' }, { name: 'P', access: 'admin' }, { name: 'P', show: 'terminal' }, { name: 'P', apps: ['android'] }, { name: 'P', apps: [] }]) {
      expect((await pair(bad)).success).toBe(false);
    }
    expect(api.pairDevice).not.toHaveBeenCalled();
    expect((await pair({ show: 'file' })).success).toBe(true); // name defaults to "Phone"
    expect(api.pairDevice).toHaveBeenCalledWith(expect.objectContaining({ name: 'Phone' }));
  });

  it('phone_daemon validates action, paths, port, bind and apps', async () => {
    const d = tool('phone_daemon');
    for (const bad of [{}, { action: 'restart' }, { action: 'start', projects: ['rel'] }, { action: 'start', workspaces: '/a' }, { action: 'start', bundle: 'b' },
      { action: 'start', port: 80 }, { action: 'start', port: 70000 }, { action: 'start', port: 8789.5 }, { action: 'start', bind: 'example.com' }, { action: 'start', full: 'yes' },
      { action: 'start', projects: Array.from({ length: 33 }, (_, i) => `/p${i}`) }]) {
      expect((await d(bad)).success).toBe(false);
    }
    expect(api.startDaemon).not.toHaveBeenCalled();
  });

  it('phone_revoke validates the device id pattern', async () => {
    for (const id of ['dev_short', 'device_abcdefgh', 'dev_abcdefgh/..', 42]) {
      expect((await tool('phone_revoke')({ deviceId: id })).success).toBe(false);
    }
    expect(api.revokeDevice).not.toHaveBeenCalled();
  });
});

describe('phone tools — calls and output whitelisting', () => {
  beforeEach(install);

  it('phone_pair defaults show=window and returns only whitelisted fields', async () => {
    const r = await tool('phone_pair')({ name: 'My iPhone', access: 'full' });
    expect(api.pairDevice).toHaveBeenCalledWith({ name: 'My iPhone', access: 'full', apps: ['ruflo', 'orca'], show: 'window' });
    expect(Object.keys(r).sort()).toEqual(['access', 'deviceId', 'expiresAt', 'shownIn', 'success', 'warning']);
    const text = JSON.stringify(r);
    expect(text).not.toMatch(/123-456|pair\?|QRDATA|ruflo:\/\//);
    expect(r).not.toHaveProperty('code');
    expect(r).not.toHaveProperty('url');
  });

  it('phone_daemon start passes validated options and whitelists the status', async () => {
    const r = await tool('phone_daemon')({ action: 'start', full: true, projects: ['/a'], workspaces: ['/w'], bundle: '/b', apps: ['orca'], port: 8789, bind: '100.64.0.1' });
    expect(api.startDaemon).toHaveBeenCalledWith({ full: true, projects: ['/a'], workspaces: ['/w'], apps: ['orca'], bundle: '/b', port: 8789, bind: '100.64.0.1' });
    expect(r).toEqual({ success: true, daemon: { running: true, full: false } });
    expect(JSON.stringify(await tool('phone_status')())).not.toContain('pair?');
    expect(await tool('phone_daemon')({ action: 'stop' })).toEqual({ success: true, stopped: true });
  });

  it('phone_devices and phone_revoke strip unknown fields', async () => {
    expect(await tool('phone_devices')()).toEqual({ success: true, devices: [{ deviceId: 'dev_abcdefgh12', name: 'P', access: 'read', pending: false, lastSeenAt: null }] });
    expect(await tool('phone_revoke')({ deviceId: 'dev_abcdefgh12' })).toEqual({ success: true, revoked: true });
  });

  it('maps package error codes and hides raw messages', async () => {
    api.pairDevice.mockRejectedValueOnce(Object.assign(new Error('secret detail pair?code=9'), { code: 'daemon_not_full' }));
    const r = await tool('phone_pair')({ name: 'P', access: 'full' });
    expect(r).toMatchObject({ success: false, code: 'daemon_not_full' });
    api.pairDevice.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'daemon_not_running' }));
    expect(await tool('phone_pair')({ name: 'P' })).toMatchObject({ success: false, code: 'daemon_not_running' });
    api.listDevices.mockRejectedValueOnce(new Error('boom pair?code=1'));
    const other = await tool('phone_devices')();
    expect(other).toMatchObject({ success: false, code: 'phone_host_error' });
    expect(JSON.stringify([r, other])).not.toContain('pair?code');
  });
});
