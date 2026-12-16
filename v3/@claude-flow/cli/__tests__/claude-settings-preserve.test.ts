/**
 * `ruflo spinner` and `ruflo announcements` edit ~/.claude/settings.json,
 * which holds the user's whole Claude Code configuration (permissions, hooks,
 * env, MCP servers). The first-run hook runs `enable --yes` unprompted, so a
 * settings file ruflo cannot parse must never be replaced by ruflo's key alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const writes: string[] = [];
vi.mock('../src/output.js', () => {
  const record = (...parts: unknown[]) => { writes.push(parts.map(String).join(' ')); };
  return { output: new Proxy({}, { get: () => vi.fn(record) }) };
});

let home: string;
let settingsPath: string;

const COMMANDS = [
  {
    name: 'spinner',
    load: async () => (await import('../src/commands/spinner.js')).spinnerCommand,
    installed: (s: any) => s.spinnerVerbs?.verbs?.length ?? 0,
  },
  {
    name: 'announcements',
    load: async () => (await import('../src/commands/announcements.js')).announcementsCommand,
    installed: (s: any) => s.companyAnnouncements?.length ?? 0,
  },
];

const backups = () =>
  fs.readdirSync(path.dirname(settingsPath)).filter(f => f.startsWith('settings.json.bak-')).sort();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'spinner-settings-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  settingsPath = path.join(home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  writes.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

// Hand-edited settings often carry a comment or a trailing comma.
const UNPARSEABLE = '{\n  // my permissions\n  "permissions": { "allow": ["Bash(npm test)"] },\n  "model": "opus",\n}\n';

describe.each(COMMANDS)('ruflo $name keeps a settings.json it cannot parse', ({ load, installed }) => {
  async function run(sub: string, flags: Record<string, unknown> = {}) {
    vi.resetModules();
    const command = await load();
    const cmd = command.subcommands!.find(c => c.name === sub)!;
    return cmd.action!({ flags, args: [], cwd: home } as any);
  }

  it('enable refuses and leaves the file byte-for-byte unchanged', async () => {
    fs.writeFileSync(settingsPath, UNPARSEABLE);
    const result = await run('enable', { yes: true });
    expect(result.success).toBe(false);
    expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(UNPARSEABLE);
    expect(writes.join('\n')).toMatch(/settings\.json/);
  });

  it('enable refuses a settings.json that is JSON but not an object', async () => {
    for (const body of ['null\n', '[1, 2]\n']) {
      fs.writeFileSync(settingsPath, body);
      const result = await run('enable', { yes: true });
      expect(result.success).toBe(false);
      expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(body);
    }
  });

  it('disable does not report success over a file it could not read', async () => {
    fs.writeFileSync(settingsPath, UNPARSEABLE);
    const result = await run('disable');
    expect(result.success).toBe(false);
    expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(UNPARSEABLE);
  });

  it('reset backs up the current file even when it cannot be parsed', async () => {
    const good = '{ "model": "sonnet" }\n';
    fs.writeFileSync(`${settingsPath}.bak-2026-01-01T00-00-00-000Z`, good);
    fs.writeFileSync(settingsPath, UNPARSEABLE);
    const result = await run('reset', { yes: true });
    expect(result.success).toBe(true);
    expect(fs.readFileSync(settingsPath, 'utf-8')).toBe(good);
    const kept = backups().map(f => fs.readFileSync(path.join(path.dirname(settingsPath), f), 'utf-8'));
    expect(kept).toContain(UNPARSEABLE);
  });

  it('reads a settings.json saved with a UTF-8 BOM and keeps its other keys', async () => {
    const original = '﻿{ "model": "opus", "permissions": { "allow": ["Bash(ls)"] } }\n';
    fs.writeFileSync(settingsPath, original);
    const result = await run('enable', { yes: true });
    expect(result.success).toBe(true);
    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
    expect(after.model).toBe('opus');
    expect(after.permissions).toEqual({ allow: ['Bash(ls)'] });
    expect(installed(after)).toBeGreaterThan(0);
    const kept = backups().map(f => fs.readFileSync(path.join(path.dirname(settingsPath), f), 'utf-8'));
    expect(kept).toContain(original);
  });

  it('a second backup in the same millisecond does not overwrite the first', async () => {
    fs.writeFileSync(settingsPath, '{ "model": "opus" }\n');
    const now = Date.parse('2026-12-15T00:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const RealDate = Date;
    vi.stubGlobal('Date', class extends RealDate {
      constructor(...a: any[]) { super(...((a.length ? a : [now]) as [])); }
      static now() { return now; }
    });
    try {
      await run('enable', { yes: true });
      await run('disable');
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
    const kept = backups().map(f => fs.readFileSync(path.join(path.dirname(settingsPath), f), 'utf-8'));
    expect(kept).toHaveLength(2);
    expect(kept).toContain('{ "model": "opus" }\n');
  });
});
