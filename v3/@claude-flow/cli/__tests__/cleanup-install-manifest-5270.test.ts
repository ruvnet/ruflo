/**
 * #5270 — init records what it writes; cleanup removes only those files, and
 * only while they are unmodified. The manifest is untrusted input to a delete.
 *
 * HOME and CLAUDE_CONFIG_DIR point at temp dirs, so neither init nor the
 * global report reads or writes the real ~/.claude.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../src/output.js', () => ({ output: new Proxy({}, {
  get: (_target, name) => name === 'writeln' ? () => {} : (value: unknown) => value,
}) }));
import { cleanupCommand } from '../src/commands/cleanup.js';
import { findTemplateRoot } from '../src/commands/cleanup-manifest.js';
import { collectGlobalFindings } from '../src/commands/cleanup-config.js';
import { CommandParser } from '../src/parser.js';
import { executeInit, executeUpgrade } from '../src/init/executor.js';
import { DEFAULT_INIT_OPTIONS, type InitOptions } from '../src/init/types.js';
import { INSTALL_MANIFEST_PATH, readInstallManifest, type InstallManifest } from '../src/init/install-manifest.js';

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let root: string;
let project: string;
let outside: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cleanup-5270-'));
  project = join(root, 'project');
  outside = join(root, 'outside');
  mkdirSync(project, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(root, 'home', '.claude'), { recursive: true });
  for (const key of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR']) saved[key] = process.env[key];
  process.env.HOME = join(root, 'home');
  process.env.USERPROFILE = join(root, 'home');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'home', '.claude');
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function initOptions(): InitOptions {
  const o = structuredClone(DEFAULT_INIT_OPTIONS);
  o.targetDir = project;
  o.skipGlobalClaudeMd = true;
  o.runtime = { ...o.runtime, memoryBackend: 'memory' };
  return o;
}

async function init(overrides: Partial<InitOptions> = {}): Promise<InstallManifest> {
  const result = await executeInit({ ...initOptions(), ...overrides });
  expect(result.errors).toEqual([]);
  const manifest = readInstallManifest(project);
  expect(manifest).not.toBeNull();
  return manifest!;
}

async function cleanup(...argv: string[]) {
  const parser = new CommandParser();
  parser.registerCommand(cleanupCommand);
  const { flags } = parser.parse(['cleanup', ...argv]);
  const result = await cleanupCommand.action!({ args: [], flags, cwd: project, interactive: false });
  expect(result?.success).toBe(true);
  return result!.data as { project: { global: Array<{ what: string; where: string; remove: string }>; plan: { rejected: Array<{ path: string; reason: string }>; templateIdentical: string[]; kept: string[] } } };
}

function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const agentEntries = (m: InstallManifest) => m.files.filter((f) => f.path.startsWith('.claude/agents/'));

function writeManifest(files: Array<{ path: string; sha256: string }>, createdConfigFiles: string[] = []) {
  mkdirSync(join(project, '.claude-flow'), { recursive: true });
  writeFileSync(join(project, ...INSTALL_MANIFEST_PATH.split('/')), JSON.stringify({
    version: 1, cliVersion: 'test', createdAt: new Date().toISOString(), files, createdConfigFiles,
  }));
}

describe('init writes the install manifest (#5270)', () => {
  it('records each file it wrote with its hash, and no merged config file', async () => {
    const manifest = await init();
    expect(manifest.files.length).toBeGreaterThan(20);
    for (const entry of manifest.files) {
      expect(entry.path).not.toMatch(/^\/|\\|(^|\/)\.\.(\/|$)/);
      expect(entry.sha256).toBe(sha(readFileSync(join(project, ...entry.path.split('/')))));
    }
    const paths = manifest.files.map((f) => f.path);
    expect(agentEntries(manifest).length).toBeGreaterThan(0);
    expect(paths.some((p) => p.startsWith('.claude/skills/'))).toBe(true);
    expect(paths.some((p) => p.startsWith('.claude/commands/'))).toBe(true);
    expect(paths).toContain('.claude/helpers/statusline.cjs');
    expect(paths).toContain('CLAUDE.md');
    expect(paths).not.toContain('.claude/settings.json');
    expect(paths).not.toContain('.mcp.json');
    expect(manifest.createdConfigFiles).toEqual(expect.arrayContaining(['.claude/settings.json', '.mcp.json']));
  });

  it('a second init keeps earlier entries (it skips existing files instead of erasing ownership)', async () => {
    const first = await init();
    // A re-run meets init's own settings.json; keep it so the gate does not stop the run.
    const second = await init({ riskySettings: 'keep' });
    expect(second.files.map((f) => f.path)).toEqual(first.files.map((f) => f.path));
    expect(second.updatedAt).toBeTruthy();
  });

  it('init --upgrade merges the files it rewrites into the existing manifest', async () => {
    const before = await init();
    const statusline = join(project, '.claude', 'helpers', 'statusline.cjs');
    writeFileSync(statusline, '// stale\n');
    const result = await executeUpgrade(project);
    expect(result.success).toBe(true);
    const after = readInstallManifest(project)!;
    expect(after.files.map((f) => f.path)).toEqual(expect.arrayContaining(before.files.map((f) => f.path)));
    expect(after.files.find((f) => f.path === '.claude/helpers/statusline.cjs')!.sha256).toBe(sha(readFileSync(statusline)));
  });

  it('does not claim a CLAUDE.md or .mcp.json that was there before init', async () => {
    writeFileSync(join(project, 'CLAUDE.md'), '# mine\n');
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { mine: { command: 'x' } } }));
    const manifest = await init();
    expect(manifest.files.map((f) => f.path)).not.toContain('CLAUDE.md');
    expect(manifest.createdConfigFiles ?? []).not.toContain('.mcp.json');
  });
});

describe('cleanup uses the manifest (#5270)', () => {
  it('--force removes unmodified recorded files and keeps modified and user-added ones', async () => {
    const manifest = await init();
    const [unmodified, modified] = agentEntries(manifest).map((f) => f.path);
    writeFileSync(join(project, ...modified.split('/')), 'my edits\n');
    const userAgent = join(project, '.claude', 'agents', 'mine', 'helper.md');
    mkdirSync(dirname(userAgent), { recursive: true });
    writeFileSync(userAgent, '# my agent\n');

    await cleanup('--force');

    expect(existsSync(join(project, ...unmodified.split('/')))).toBe(false);
    expect(readFileSync(join(project, ...modified.split('/')), 'utf-8')).toBe('my edits\n');
    expect(readFileSync(userAgent, 'utf-8')).toBe('# my agent\n');
    expect(existsSync(join(project, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(project, '.claude-flow'))).toBe(false);
    // The three roots stay; only directories emptied by the deletes go.
    expect(existsSync(join(project, '.claude', 'agents'))).toBe(true);
    expect(tree(join(project, '.claude', 'agents')).sort()).toEqual(
      [relative(join(project, '.claude', 'agents'), join(project, ...modified.split('/'))), join('mine', 'helper.md')].sort(),
    );
    expect(existsSync(join(project, '.claude', 'skills'))).toBe(true);
    expect(readdirSync(join(project, '.claude', 'skills'))).toEqual([]);
  });

  it('a dry run deletes nothing', async () => {
    await init();
    const before = tree(project);
    const beforeMcp = readFileSync(join(project, '.mcp.json'), 'utf-8');
    await cleanup();
    expect(tree(project)).toEqual(before);
    expect(readFileSync(join(project, '.mcp.json'), 'utf-8')).toBe(beforeMcp);
  });

  it('refuses manifest entries outside the project, absolute, symlinked, or outside init\'s directories', async () => {
    const secret = join(outside, 'secret.md');
    writeFileSync(secret, 'secret\n');
    const hash = sha('secret\n');
    mkdirSync(join(project, '.claude', 'agents'), { recursive: true });
    symlinkSync(secret, join(project, '.claude', 'agents', 'link.md'));
    symlinkSync(outside, join(project, '.claude', 'agents', 'linked-dir'));
    mkdirSync(join(project, 'src'), { recursive: true });
    writeFileSync(join(project, 'src', 'index.ts'), 'secret\n');
    writeManifest([
      { path: '../outside/secret.md', sha256: hash },
      { path: '.claude/agents/../../../outside/secret.md', sha256: hash },
      { path: secret, sha256: hash },
      { path: '/etc/passwd', sha256: existsSync('/etc/passwd') ? sha(readFileSync('/etc/passwd')) : hash },
      { path: '.claude/agents/link.md', sha256: hash },
      { path: '.claude/agents/linked-dir/secret.md', sha256: hash },
      { path: '.claude\\agents\\x.md', sha256: hash },
      { path: 'src/index.ts', sha256: hash },
    ]);

    const data = await cleanup('--force');

    expect(readFileSync(secret, 'utf-8')).toBe('secret\n');
    expect(readFileSync(join(project, 'src', 'index.ts'), 'utf-8')).toBe('secret\n');
    if (existsSync('/etc/passwd')) expect(existsSync('/etc/passwd')).toBe(true);
    const rejected = Object.fromEntries(data.project.plan.rejected.map((r) => [r.path, r.reason]));
    expect(rejected['.claude/agents/link.md']).toBe('symlink');
    expect(rejected['.claude/agents/linked-dir/secret.md']).toBe('symlink');
    expect(rejected['src/index.ts']).toMatch(/not a place init writes/);
    expect(rejected['../outside/secret.md']).toBeTruthy();
    expect(rejected['.claude/agents/../../../outside/secret.md']).toBeTruthy();
    expect(rejected[secret]).toBeTruthy();
    expect(rejected['/etc/passwd']).toBeTruthy();
    expect(rejected['.claude\\agents\\x.md']).toBeTruthy();
  });
});

describe('cleanup on an install without a manifest (#5270)', () => {
  it('--prune-templates removes only files byte-identical to the shipped templates', async () => {
    const manifest = await init();
    rmSync(join(project, ...INSTALL_MANIFEST_PATH.split('/')));
    const [identical, changed] = agentEntries(manifest).map((f) => f.path);
    writeFileSync(join(project, ...changed.split('/')), 'changed\n');
    const userAgent = join(project, '.claude', 'agents', 'core', 'my-own.md');
    writeFileSync(userAgent, '# mine\n');

    // Without the flag nothing under .claude/agents goes.
    await cleanup('--force');
    expect(existsSync(join(project, ...identical.split('/')))).toBe(true);

    const data = await cleanup('--force', '--prune-templates');
    expect(data.project.plan.templateIdentical).toContain(identical);
    expect(existsSync(join(project, ...identical.split('/')))).toBe(false);
    expect(readFileSync(join(project, ...changed.split('/')), 'utf-8')).toBe('changed\n');
    expect(readFileSync(userAgent, 'utf-8')).toBe('# mine\n');
  });

  it('never uses the project\'s own .claude as the template directory', () => {
    expect(findTemplateRoot(PACKAGE_ROOT)).toBeNull();
    expect(findTemplateRoot(project)).not.toBeNull();
  });

  it('accepts a CLI installed locally under the project\'s node_modules', () => {
    const pkg = join(project, 'node_modules', '@claude-flow', 'cli');
    mkdirSync(join(pkg, '.claude', 'agents'), { recursive: true });
    mkdirSync(join(pkg, 'dist', 'src', 'commands'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@claude-flow/cli' }));
    expect(findTemplateRoot(project, join(pkg, 'dist', 'src', 'commands'))).toBe(join(pkg, '.claude'));
  });
});

describe('cleanup and .claude/settings.json (#5270)', () => {
  it('deletes a settings.json init created once only ruflo entries were in it', async () => {
    await init();
    await cleanup('--force');
    expect(existsSync(join(project, '.claude', 'settings.json'))).toBe(false);
  });

  it('keeps the user\'s keys, and the .env deny rules, in a settings.json init merged into', async () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ model: 'mine', permissions: { allow: ['Bash(ls)'], deny: ['Read(./.env)'] } }));
    await init();
    await cleanup('--force');
    const left = JSON.parse(readFileSync(join(project, '.claude', 'settings.json'), 'utf-8'));
    expect(left.model).toBe('mine');
    expect(left.permissions.allow).toEqual(['Bash(ls)']);
    // The user wrote this rule (same text init uses); a merged file keeps it.
    expect(left.permissions.deny).toEqual(['Read(./.env)']);
    expect(left.hooks).toBeUndefined();
    expect(left.claudeFlow).toBeUndefined();
    expect(left.env?.CLAUDE_FLOW_V3_ENABLED).toBeUndefined();
  });
});

describe('cleanup reports what ruflo left outside the project (#5270)', () => {
  it('lists plugins, the global CLAUDE.md block, caches and npx entries, and deletes none of them', async () => {
    const home = join(root, 'home');
    const plugins = join(home, '.claude', 'plugins');
    mkdirSync(plugins, { recursive: true });
    writeFileSync(join(plugins, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
      'ruflo-core@ruflo': [{ scope: 'project', projectPath: join(root, 'gone') }, null],
      'other@elsewhere': [{ scope: 'user' }],
    } }));
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), '# mine\n\n# Ruflo Integration (auto-generated by ruflo init)\nx\n');
    mkdirSync(join(home, '.cache', 'ruflo'), { recursive: true });
    const npx = join(home, '.npm', '_npx', 'abc123', 'node_modules', 'ruflo');
    mkdirSync(npx, { recursive: true });
    const savedCache = process.env.npm_config_cache;
    delete process.env.npm_config_cache;
    try {
      const findings = collectGlobalFindings(home);
      const text = findings.map((f) => `${f.what} | ${f.where} | ${f.remove}`).join('\n');
      expect(text).toContain('claude plugin uninstall ruflo-core@ruflo');
      expect(text).toContain('(project gone)');
      expect(text).not.toContain('other@elsewhere');
      expect(text).toContain('Ruflo Integration');
      expect(text).toContain(join(home, '.cache', 'ruflo'));
      expect(text).toContain(join(home, '.npm', '_npx', 'abc123'));

      mkdirSync(join(project, '.claude-flow'), { recursive: true });
      const data = await cleanup('--force');
      expect(data.project.global.length).toBe(findings.length);
    } finally {
      if (savedCache === undefined) delete process.env.npm_config_cache;
      else process.env.npm_config_cache = savedCache;
    }
    expect(existsSync(join(home, '.cache', 'ruflo'))).toBe(true);
    expect(existsSync(npx)).toBe(true);
    expect(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8')).toContain('Ruflo Integration');
    expect(existsSync(join(plugins, 'installed_plugins.json'))).toBe(true);
  });
});

describe('cleanup and .mcp.json (#5270)', () => {
  it('removes ruflo\'s server and keeps the user\'s', async () => {
    await init();
    const mcpPath = join(project, '.mcp.json');
    const mcp = JSON.parse(readFileSync(mcpPath, 'utf-8'));
    expect(mcp.mcpServers['claude-flow']).toBeTruthy();
    mcp.mcpServers.mine = { command: 'node', args: ['server.js'] };
    writeFileSync(mcpPath, JSON.stringify(mcp));

    await cleanup('--force');

    expect(JSON.parse(readFileSync(mcpPath, 'utf-8'))).toEqual({ mcpServers: { mine: { command: 'node', args: ['server.js'] } } });
  });

  it('deletes .mcp.json init created once only ruflo\'s server was in it', async () => {
    await init();
    await cleanup('--force');
    expect(existsSync(join(project, '.mcp.json'))).toBe(false);
  });

  it('leaves the emptied file when the manifest does not say init created it', async () => {
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({
      mcpServers: { 'claude-flow': { command: 'cmd', args: ['/c', 'npx', '-y', 'ruflo@3.80.0', 'mcp', 'start'] } },
    }));
    mkdirSync(join(project, '.claude-flow'), { recursive: true });
    await cleanup('--force');
    expect(JSON.parse(readFileSync(join(project, '.mcp.json'), 'utf-8'))).toEqual({ mcpServers: {} });
  });

  it('keeps .mcp.json untouched with --keep-config', async () => {
    await init();
    const before = readFileSync(join(project, '.mcp.json'), 'utf-8');
    await cleanup('--force', '--keep-config');
    expect(readFileSync(join(project, '.mcp.json'), 'utf-8')).toBe(before);
  });
});
