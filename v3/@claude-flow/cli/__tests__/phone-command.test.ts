/**
 * `ruflo phone` — delegates to the opt-in @claude-flow/phone-host bin.
 * A stub package in a temp prefix stands in for the real host; the child runner
 * is injected, so nothing is spawned and npm never runs.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { phoneCommand, phoneCommandDeps, forwardArgs } from '../src/commands/phone.js';
import { phoneHostDeps, PREFIX_ENV, setupArgs } from '../src/phone/phone-host.js';
import type { CommandContext, ParsedFlags } from '../src/types.js';

let prefix: string;
let calls: Array<{ command: string; args: string[] }>;
const savedCmd = { ...phoneCommandDeps };
const savedHost = { ...phoneHostDeps };

function install(version = '1.0.0'): string {
  const pkg = path.join(prefix, 'node_modules', '@claude-flow', 'phone-host');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(pkg, 'src'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@claude-flow/phone-host', version }));
  fs.writeFileSync(path.join(pkg, 'bin', 'ruflo-phone.mjs'), '');
  fs.writeFileSync(path.join(pkg, 'src', 'index.mjs'), '');
  return path.join(pkg, 'bin', 'ruflo-phone.mjs');
}

function ctx(args: string[] = [], flags: Partial<ParsedFlags> = {}): CommandContext {
  return { args, flags: { _: [], format: 'text', interactive: true, ...flags } as ParsedFlags, cwd: prefix, interactive: false };
}

function sub(...names: string[]) {
  let cmd = phoneCommand;
  for (const n of names) {
    const next = cmd.subcommands?.find((s) => s.name === n);
    if (!next) throw new Error(`missing subcommand ${names.join(' ')}`);
    cmd = next;
  }
  return cmd.action!;
}

beforeEach(() => {
  prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-command-test-'));
  calls = [];
  phoneHostDeps.env = { [PREFIX_ENV]: prefix };
  phoneHostDeps.importEntry = async () => ({ daemonStatus: async () => ({ running: true, endpoint: 'https://100.64.0.1:8789', full: true, code: 'SECRET' }) }) as never;
  phoneCommandDeps.platform = 'linux';
  phoneCommandDeps.run = (command, args) => { calls.push({ command, args }); return 0; };
});

afterEach(() => {
  Object.assign(phoneCommandDeps, savedCmd);
  Object.assign(phoneHostDeps, savedHost);
  fs.rmSync(prefix, { recursive: true, force: true });
});

describe('ruflo phone — registry', () => {
  it('is lazily registered and exposes the expected subcommands', async () => {
    const { getCommandAsync } = await import('../src/commands/index.js');
    const cmd = await getCommandAsync('phone');
    expect(cmd?.name).toBe('phone');
    expect(phoneCommand.subcommands!.map((s) => s.name)).toEqual(['setup', 'status', 'start', 'daemon', 'pair', 'devices', 'revoke', 'interfaces']);
    expect(phoneCommand.subcommands!.find((s) => s.name === 'daemon')!.subcommands!.map((s) => s.name)).toEqual(['start', 'stop', 'status']);
  });
});

describe('ruflo phone — not installed', () => {
  for (const [names, args] of [[['pair'], []], [['devices'], []], [['daemon', 'start'], []], [['revoke'], ['dev_abcdefgh']], [['interfaces'], []]] as const) {
    it(`${names.join(' ')} points at setup and runs nothing`, async () => {
      const result = await sub(...names)(ctx([...args]));
      expect(result).toMatchObject({ success: false, exitCode: 1 });
      expect(calls).toEqual([]);
    });
  }

  it('refuses a relative prefix override', async () => {
    phoneHostDeps.env = { [PREFIX_ENV]: 'relative/dir' };
    expect(await sub('devices')(ctx())).toMatchObject({ success: false });
    expect(calls).toEqual([]);
  });

  it('status reports not installed without failing', async () => {
    const result = await sub('status')(ctx([], { json: true }));
    expect(result).toMatchObject({ success: true, data: { installed: false, daemon: null } });
  });
});

describe('ruflo phone — delegation to the bin', () => {
  it('rebuilds daemon start argv from declared options, repeated --project included', async () => {
    const bin = install();
    const result = await sub('daemon', 'start')(ctx([], { full: true, project: ['/a', '/b'], port: '8789', app: 'both' }));
    expect(result.success).toBe(true);
    expect(calls).toEqual([{ command: process.execPath, args: [bin, 'daemon', 'start', '--project', '/a', '--project', '/b', '--port', '8789', '--app', 'both', '--full'] }]);
  });

  it('passes pair options and a valid revoke id through', async () => {
    const bin = install();
    await sub('pair')(ctx([], { full: true, name: 'My Phone', show: 'terminal' }));
    await sub('revoke')(ctx(['dev_abcdefgh12']));
    expect(calls.map((c) => c.args)).toEqual([
      [bin, 'pair', '--full', '--name', 'My Phone', '--show', 'terminal'],
      [bin, 'revoke', 'dev_abcdefgh12'],
    ]);
  });

  it('refuses unknown flags, bad ports, bad ids and stray arguments', async () => {
    install();
    expect(await sub('start')(ctx([], { bogus: '1' }))).toMatchObject({ success: false });
    expect(await sub('daemon', 'start')(ctx([], { port: '80' }))).toMatchObject({ success: false });
    expect(await sub('pair')(ctx([], { app: 'android' }))).toMatchObject({ success: false });
    expect(await sub('revoke')(ctx(['dev_x']))).toMatchObject({ success: false });
    expect(await sub('revoke')(ctx([]))).toMatchObject({ success: false });
    expect(await sub('devices')(ctx(['extra']))).toMatchObject({ success: false });
    expect(calls).toEqual([]);
  });

  it('forwardArgs ignores global flags the parser fills in', () => {
    expect(forwardArgs(['devices'], ['json'], ctx([], { verbose: false, json: true }))).toEqual({ args: ['devices', '--json'] });
  });

  it('status reads only whitelisted daemon fields', async () => {
    install();
    const result = await sub('status')(ctx([], { json: true }));
    expect(result.data).toMatchObject({ installed: true, version: '1.0.0', daemon: { running: true, full: true } });
    expect(JSON.stringify(result.data)).not.toContain('SECRET');
  });
});

describe('ruflo phone setup', () => {
  it('runs the exact npm install into the prefix with inherited stdio', async () => {
    phoneCommandDeps.run = (command, args) => { calls.push({ command, args }); install('1.2.3'); return 0; };
    const result = await sub('setup')(ctx([], { version: '1.2.3' }));
    expect(result).toMatchObject({ success: true, data: { prefix, version: '1.2.3' } });
    expect(calls).toEqual([{ command: 'npm', args: ['install', '--prefix', prefix, '--no-audit', '--no-fund', '@claude-flow/phone-host@1.2.3'] }]);
  });

  it('defaults to ^1.0.0', () => {
    expect(setupArgs('/p').at(-1)).toBe('@claude-flow/phone-host@^1.0.0');
  });

  it('wraps npm with cmd.exe on Windows', async () => {
    phoneCommandDeps.platform = 'win32';
    phoneCommandDeps.run = (command, args) => { calls.push({ command, args }); return 1; };
    expect(await sub('setup')(ctx())).toMatchObject({ success: false });
    expect(calls[0].command).toBe('cmd.exe');
    expect(calls[0].args.slice(0, 4)).toEqual(['/d', '/s', '/c', 'npm']);
    // An unquoted ^ is cmd.exe's escape character; it must reach npm intact.
    expect(calls[0].args.at(-1)).toBe('@claude-flow/phone-host@^^1.0.0');
  });

  it('`phone daemon` alone runs status and refuses flags or arguments', async () => {
    const bin = install();
    expect(await sub('daemon')(ctx([], { full: true }))).toMatchObject({ success: false });
    expect(await sub('daemon')(ctx(['restart']))).toMatchObject({ success: false });
    expect(calls).toEqual([]);
    await sub('daemon')(ctx());
    expect(calls).toEqual([{ command: process.execPath, args: [bin, 'daemon', 'status'] }]);
  });

  it('accepts device names with punctuation or emoji, refuses control characters', async () => {
    install();
    expect((await sub('pair')(ctx([], { name: 'Pixel #2 📱' }))).success).toBe(true);
    expect((await sub('pair')(ctx([], { name: 'a\u0007b' }))).success).toBe(false);
  });

  it('rejects an invalid version before running npm', async () => {
    for (const v of ['latest', '1.0', '1.0.0 && rm -rf /', '>=1.0.0']) {
      expect(await sub('setup')(ctx([], { version: v }))).toMatchObject({ success: false });
    }
    expect(calls).toEqual([]);
  });
});
