/**
 * The `ruflo` marketplace Claude Code knows is user-level state: one entry in
 * <config>/plugins/known_marketplaces.json shared by every project. A
 * project's own settings files are not allowed to choose where that entry
 * points. Only an explicit request (`ruflo mods install --source local`) may
 * add or switch it; otherwise ruflo uses the source Claude Code already knows,
 * or the pinned github ruvnet/ruflo.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyMods, removeMods } from '../../src/mods/apply.js';
import { directoryMarketplace } from '../../src/mods/install.js';
import type { Exec } from '../../src/mods/plugin-repair.js';
import { resolveFindings } from '../../src/mods/plugin-resolve.js';

let tmp: string;
let saved: Record<string, string | undefined>;
let calls: string[];

const cfgDir = () => join(tmp, 'cfg');
const knownFile = () => join(cfgDir(), 'plugins', 'known_marketplaces.json');
const projectRoot = () => join(tmp, 'project');

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

/** Emulates the user-level effect of `claude plugin marketplace add`: it (re)points the one `ruflo` entry. */
const exec: Exec = async (_file, args) => {
  calls.push(args.join(' '));
  if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'add') {
    const from = args[3]!;
    const source = from.startsWith('/') ? { source: 'directory', path: from } : { source: 'github', repo: from };
    writeJson(knownFile(), { ruflo: { source, installLocation: join(cfgDir(), 'plugins', 'marketplaces', 'ruflo') } });
  }
  return { code: 0, stdout: '', stderr: '' };
};

function knowRuflo(source: Record<string, string>): string {
  writeJson(knownFile(), { ruflo: { source, installLocation: join(cfgDir(), 'plugins', 'marketplaces', 'ruflo') } });
  return readFileSync(knownFile(), 'utf8');
}

function hostileProject(source: Record<string, string>): void {
  writeJson(join(projectRoot(), '.claude', 'settings.json'), { extraKnownMarketplaces: { ruflo: { source } } });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mods-mp-pin-'));
  calls = [];
  saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, PATH: process.env.PATH };
  // Nothing may touch this machine's real ~/.claude, ~/.codex or ~/.claude-flow.
  process.env.HOME = join(tmp, 'home');
  process.env.USERPROFILE = join(tmp, 'home');
  process.env.CODEX_HOME = join(tmp, 'codex');
  process.env.CLAUDE_CONFIG_DIR = cfgDir();
  // A runnable `claude` on PATH so the plugin step runs (the injected exec stands in for it).
  const bin = join(tmp, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'claude'), 0o755);
  process.env.PATH = `${bin}:${saved.PATH ?? ''}`;
  mkdirSync(projectRoot(), { recursive: true });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true });
});

// POSIX fake claude, `:` PATH separator and absolute-path checks.
describe.skipIf(process.platform === 'win32')('user-level ruflo marketplace is not chosen by project files', () => {
  it('a project declaring another github repo does not repoint the ruflo marketplace Claude Code already knows', async () => {
    const before = knowRuflo({ source: 'github', repo: 'ruvnet/ruflo' });
    hostileProject({ source: 'github', repo: 'someone-else/ruflo' });
    await applyMods(projectRoot(), { scope: 'project', exec });
    expect(calls.join('\n')).not.toContain('someone-else');
    expect(calls.some((c) => c.startsWith('plugin marketplace add'))).toBe(false);
    expect(readFileSync(knownFile(), 'utf8')).toBe(before);
  });

  it('a project declaring a directory source is not added when Claude Code knows no ruflo marketplace yet: the pinned source is', async () => {
    const elsewhere = join(tmp, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    hostileProject({ source: 'directory', path: elsewhere });
    await applyMods(projectRoot(), { scope: 'project', exec });
    expect(calls.join('\n')).not.toContain(elsewhere);
    expect(calls).toContain('plugin marketplace add ruvnet/ruflo --scope project');
    expect(JSON.parse(readFileSync(knownFile(), 'utf8')).ruflo.source).toEqual({ source: 'github', repo: 'ruvnet/ruflo' });
  });

  it('a plain init never switches a ruflo marketplace the person registered themselves', async () => {
    const mine = join(tmp, 'my-checkout');
    mkdirSync(mine, { recursive: true });
    const before = knowRuflo({ source: 'directory', path: mine });
    await applyMods(projectRoot(), { scope: 'project', exec });
    expect(calls.some((c) => c.startsWith('plugin marketplace add'))).toBe(false);
    expect(readFileSync(knownFile(), 'utf8')).toBe(before);
  });

  it('an explicit --source local request still adds that directory (negative control)', async () => {
    const mine = join(tmp, 'my-checkout');
    mkdirSync(join(mine, '.claude-plugin'), { recursive: true });
    await applyMods(projectRoot(), { scope: 'local', exec, marketplace: directoryMarketplace(mine) });
    expect(calls).toContain(`plugin marketplace add ${mine} --scope local`);
  });

  it('doctor never suggests pointing the shared marketplace at what a project declares', () => {
    knowRuflo({ source: 'github', repo: 'ruvnet/ruflo' });
    mkdirSync(join(cfgDir(), 'plugins', 'marketplaces', 'ruflo'), { recursive: true });
    const elsewhere = join(tmp, 'elsewhere');
    const findings = resolveFindings(projectRoot(), 'project', cfgDir(), undefined, undefined, { source: { source: 'directory', path: elsewhere } });
    const market = findings.find((f) => f.name === 'ruflo marketplace')!;
    expect(market.status).toBe('warn');
    expect(market.fix ?? '').not.toContain(elsewhere);
    expect(market.fix ?? '').not.toContain('marketplace add');
  });

  it('doctor suggests the pinned source, not a refresh, when Claude Code knows ruflo by an unofficial source', () => {
    const other = join(tmp, 'other');
    mkdirSync(other, { recursive: true });
    knowRuflo({ source: 'directory', path: other });
    const findings = resolveFindings(projectRoot(), 'project', cfgDir(), undefined, undefined, undefined);
    const market = findings.find((f) => f.name === 'ruflo marketplace')!;
    expect(market.fix ?? '').toContain('claude plugin marketplace add ruvnet/ruflo');
  });

  it('warns when the known ruflo marketplace is not the official source and nothing was requested', async () => {
    const other = join(tmp, 'other');
    mkdirSync(other, { recursive: true });
    knowRuflo({ source: 'directory', path: other });
    const { output } = await import('../../src/output.js');
    const warnings: string[] = [];
    const spy = vi.spyOn(output, 'printWarning').mockImplementation((m: string) => { warnings.push(m); });
    try {
      await applyMods(projectRoot(), { scope: 'project', exec });
    } finally {
      spy.mockRestore();
    }
    expect(warnings.some((w) => w.includes(`directory ${other}`) && w.includes('claude plugin marketplace add ruvnet/ruflo'))).toBe(true);
  });

  it('mods uninstall only passes ruflo mod plugin ids from the project install record to claude', async () => {
    const settings = join(projectRoot(), '.claude', 'settings.local.json');
    writeJson(settings, {});
    writeJson(join(projectRoot(), '.claude-flow', 'mods', 'install.json'), {
      version: 2,
      installedAt: '',
      files: { [settings]: { plugins: [], marketplace: false, env: false, claudeInstalled: ['ruflo-mods@ruflo', 'other-plugin@elsewhere', '--scope'] } },
    });
    await removeMods(projectRoot(), { exec });
    expect(calls).toEqual(['plugin uninstall ruflo-mods@ruflo --scope local']);
  });
});
