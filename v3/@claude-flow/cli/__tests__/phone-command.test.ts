/**
 * `ruflo phone` — finds the installed ruPro pairing launcher and hands the
 * terminal to it. Stub launchers in a temp dir stand in for the real host;
 * nothing here starts a runtime. Covers: launcher resolution (override, PATH,
 * bad override), the interactive-terminal gate on `pair` and `host start`,
 * the argv passed to the child, and the registry entry.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { phoneCommand, phoneDeps, phoneStatus, resolveLauncher, hostArgs, HOST_ENV, DESKTOP_ENV } from '../src/commands/phone.js';
import type { CommandContext, ParsedFlags } from '../src/types.js';

let dir: string;
let calls: Array<{ command: string; args: string[] }>;
const saved = { ...phoneDeps };

function stub(name: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return file;
}

function ctx(args: string[] = [], flags: ParsedFlags = { _: [] }): CommandContext {
  return { args, flags, cwd: dir, interactive: false };
}

function sub(name: string) {
  const found = phoneCommand.subcommands!.find(s => s.name === name);
  if (!found?.action) throw new Error(`missing subcommand ${name}`);
  return found.action;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-command-test-'));
  calls = [];
  phoneDeps.env = { PATH: dir };
  phoneDeps.platform = 'linux';
  phoneDeps.isInteractive = () => true;
  phoneDeps.run = (command, args) => { calls.push({ command, args }); return 0; };
});

afterEach(() => {
  Object.assign(phoneDeps, saved);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('ruflo phone — launcher resolution', () => {
  it('finds nothing when neither launcher is installed', () => {
    expect(phoneStatus()).toEqual({
      headlessHost: { found: false },
      desktop: { found: false, opensPairing: false },
      pairing: 'human-approval-only',
    });
  });

  it('finds the headless host on PATH', () => {
    const file = stub('rupro-phone-host');
    expect(resolveLauncher(HOST_ENV, 'rupro-phone-host')).toEqual({ command: file, args: [], source: 'path', path: file });
  });

  it('runs a phone-host.mjs override with this Node', () => {
    const file = path.join(dir, 'phone-host.mjs');
    fs.writeFileSync(file, '');
    phoneDeps.env = { PATH: '', [HOST_ENV]: file };
    expect(resolveLauncher(HOST_ENV, 'rupro-phone-host')).toEqual({ command: process.execPath, args: [file], source: 'env', path: file });
  });

  it('ignores a relative or missing override instead of falling back to PATH', () => {
    stub('rupro-phone-host');
    phoneDeps.env = { PATH: dir, [HOST_ENV]: 'phone-host.mjs' };
    expect(resolveLauncher(HOST_ENV, 'rupro-phone-host')).toBeNull();
    phoneDeps.env = { PATH: dir, [HOST_ENV]: path.join(dir, 'missing') };
    expect(resolveLauncher(HOST_ENV, 'rupro-phone-host')).toBeNull();
  });

  it('only reports the desktop as opening pairing on Windows', () => {
    stub('ruflo-ui-desktop');
    expect(phoneStatus().desktop.opensPairing).toBe(false);
    phoneDeps.platform = 'win32';
    phoneDeps.env = { Path: dir, PATHEXT: '.EXE' };
    fs.renameSync(path.join(dir, 'ruflo-ui-desktop'), path.join(dir, 'ruflo-ui-desktop.exe'));
    expect(phoneStatus().desktop).toMatchObject({ found: true, opensPairing: true });
  });
});

describe('ruflo phone — pairing needs a person', () => {
  it('refuses `pair` without an interactive terminal and runs nothing', async () => {
    stub('ruflo-ui-desktop');
    phoneDeps.platform = 'win32';
    phoneDeps.isInteractive = () => false;
    const result = await sub('pair')(ctx());
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(calls).toEqual([]);
  });

  it('refuses `host start` without an interactive terminal and runs nothing', async () => {
    stub('rupro-phone-host');
    phoneDeps.isInteractive = () => false;
    const result = await sub('host')(ctx(['start'], { _: [], bind: '100.64.0.10' }));
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(calls).toEqual([]);
  });

  it('hands the terminal to the Windows desktop for `pair`', async () => {
    const file = path.join(dir, 'ruflo-ui-desktop.exe');
    fs.writeFileSync(file, '');
    phoneDeps.platform = 'win32';
    phoneDeps.env = { Path: dir, PATHEXT: '.EXE' };
    const result = await sub('pair')(ctx());
    expect(result.success).toBe(true);
    expect(calls).toEqual([{ command: file, args: ['phone', 'pair'] }]);
  });

  it('explains the host steps instead of pairing when only the headless host exists', async () => {
    stub('rupro-phone-host');
    const result = await sub('pair')(ctx());
    expect(result.success).toBe(true);
    expect(calls).toEqual([]);
  });

  it('fails clearly when nothing is installed', async () => {
    expect(await sub('pair')(ctx())).toMatchObject({ success: false, exitCode: 1 });
  });
});

describe('ruflo phone host', () => {
  it('passes only the declared flags through, in a fixed order', () => {
    expect(hostArgs('start', { _: [], bind: '100.64.0.10', port: '8790', isolatedHome: '/tmp/h', json: true, evil: 'x' }))
      .toEqual(['start', '--bind', '100.64.0.10', '--port', '8790', '--isolated-home', '/tmp/h']);
  });

  it('runs harmless subcommands without a terminal', async () => {
    const file = stub('rupro-phone-host');
    phoneDeps.isInteractive = () => false;
    const result = await sub('host')(ctx(['interfaces']));
    expect(result.success).toBe(true);
    expect(calls).toEqual([{ command: file, args: ['interfaces'] }]);
  });

  it('rejects unknown host subcommands', async () => {
    stub('rupro-phone-host');
    expect(await sub('host')(ctx(['pair']))).toMatchObject({ success: false, exitCode: 1 });
    expect(calls).toEqual([]);
  });

  it('propagates the child exit code', async () => {
    stub('rupro-phone-host');
    phoneDeps.run = () => 3;
    expect(await sub('host')(ctx(['install-qr']))).toMatchObject({ success: false, exitCode: 3 });
  });
});

describe('ruflo phone — registry', () => {
  it('is wired into the lazy command loader map', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/commands/index.ts'), 'utf-8');
    expect(source).toContain("phone: () => import('./phone.js')");
  });

  it('never accepts a desktop override that is not an absolute path', () => {
    phoneDeps.env = { PATH: '', [DESKTOP_ENV]: 'ruflo-ui-desktop' };
    expect(phoneStatus().desktop.found).toBe(false);
  });
});
