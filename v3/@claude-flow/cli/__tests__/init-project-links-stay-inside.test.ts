/**
 * init / upgrade / helper refresh write into a project directory that may be a
 * cloned repository. Links shipped inside it must not carry those writes to
 * files or directories outside the project. Links that stay inside still work.
 *
 * HOME and CLAUDE_CONFIG_DIR point at temp dirs, so nothing touches the real ~/.claude.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';

import { executeInit, executeUpgrade, executeUpgradeWithMissing } from '../src/init/executor.js';
import { DEFAULT_INIT_OPTIONS, type InitOptions } from '../src/init/types.js';
import { autoRefreshHelpersIfStale } from '../src/init/helper-refresh.js';
import { canonicalManifestBytes, sha256Hex } from '../src/init/helper-signing.js';
import { assertProjectWritePath, isProjectWritePathSafe } from '../src/init/project-write-guard.js';
import { executeGrokInit } from '../src/init/grok-generator.js';
import { ANTIGRAVITY_SKILLS, executeAntigravityInit } from '../src/init/antigravity-generator.js';
import { repinProject } from '../src/init/repin.js';
import { recordMemoryPackagePath } from '../src/init/memory-package-resolver.js';

let root: string;
let project: string;
let outside: string;
const saved: Record<string, string | undefined> = {};
let savedCwd: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'init-links-')));
  project = join(root, 'project');
  outside = join(root, 'outside');
  mkdirSync(project, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'precious.txt'), 'ORIGINAL\n');
  mkdirSync(join(root, 'home', '.claude'), { recursive: true });
  for (const key of ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR']) saved[key] = process.env[key];
  process.env.HOME = join(root, 'home');
  process.env.USERPROFILE = join(root, 'home');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'home', '.claude');
  // Every link target lives under this temp sandbox, and cwd is the temp project too.
  savedCwd = process.cwd();
  process.chdir(project);
});
afterEach(() => {
  process.chdir(savedCwd);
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

/** Listing + contents + modes of everything under `outside`. */
function snapshotOutside(): string {
  const rows: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isDirectory()) { rows.push(`d ${p} ${st.mode}`); walk(p); }
      else rows.push(`f ${p} ${st.mode} ${readFileSync(p, 'utf-8')}`);
    }
  };
  walk(outside);
  return rows.join('\n');
}

describe('project write guard', () => {
  it('accepts plain and in-project paths, refuses links that leave or dangle', () => {
    mkdirSync(join(project, 'real'), { recursive: true });
    symlinkSync(join(project, 'real'), join(project, 'inner'));
    symlinkSync(outside, join(project, 'out'));
    symlinkSync(join(outside, 'missing.txt'), join(project, 'dangling'));
    expect(isProjectWritePathSafe(project, join(project, 'a', 'b.txt'))).toBe(true);
    expect(isProjectWritePathSafe(project, join(project, 'inner', 'x.txt'))).toBe(true);
    expect(isProjectWritePathSafe(project, join(project, 'out', 'x.txt'))).toBe(false);
    expect(isProjectWritePathSafe(project, join(project, 'dangling'))).toBe(false);
    expect(() => assertProjectWritePath(project, join(root, 'elsewhere.txt'))).toThrow(/outside the project/);
  });
});

describe('init does not write through links that leave the project', () => {
  it('refuses a CLAUDE.md that links to an outside file', async () => {
    symlinkSync(join(outside, 'precious.txt'), join(project, 'CLAUDE.md'));
    const before = snapshotOutside();
    const result = await executeInit(initOptions());
    expect(snapshotOutside()).toBe(before);
    expect(result.success).toBe(false);
    expect(result.errors.join('\n')).toMatch(/link/);
  });

  it('refuses a .claude/settings.json that links to an outside file (with --force too)', async () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(outside, 'settings.json'), '{"keep":true}\n');
    symlinkSync(join(outside, 'settings.json'), join(project, '.claude', 'settings.json'));
    const before = snapshotOutside();
    const o = initOptions();
    o.force = true;
    const result = await executeInit(o);
    expect(snapshotOutside()).toBe(before);
    expect(result.success).toBe(false);
  });

  it('refuses when .claude/helpers is a directory link out of the project', async () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    symlinkSync(outside, join(project, '.claude', 'helpers'));
    const before = snapshotOutside();
    const result = await executeInit(initOptions());
    expect(snapshotOutside()).toBe(before);
    expect(result.success).toBe(false);
  });

  it('refuses when .claude itself links out of the project', async () => {
    symlinkSync(outside, join(project, '.claude'));
    const before = snapshotOutside();
    const result = await executeInit(initOptions());
    expect(snapshotOutside()).toBe(before);
    expect(result.success).toBe(false);
  });

  it('refuses a dangling .mcp.json link (writing would create the outside target)', async () => {
    symlinkSync(join(outside, 'created-by-init.json'), join(project, '.mcp.json'));
    const before = snapshotOutside();
    await executeInit(initOptions());
    expect(snapshotOutside()).toBe(before);
    expect(existsSync(join(outside, 'created-by-init.json'))).toBe(false);
  });

  it('refuses .claude-flow linked out of the project, including the install manifest', async () => {
    symlinkSync(outside, join(project, '.claude-flow'));
    const before = snapshotOutside();
    await executeInit(initOptions());
    expect(snapshotOutside()).toBe(before);
  });

  it('refuses a nested skill directory that links out of the project (--force)', async () => {
    mkdirSync(join(project, '.claude', 'skills'), { recursive: true });
    symlinkSync(outside, join(project, '.claude', 'skills', 'swarm-orchestration'));
    mkdirSync(join(project, '.claude-flow', 'metrics'), { recursive: true });
    symlinkSync(join(outside, 'precious.txt'), join(project, '.claude-flow', 'metrics', 'swarm-activity.json'));
    const before = snapshotOutside();
    const o = initOptions();
    o.force = true;
    const result = await executeInit(o);
    expect(snapshotOutside()).toBe(before);
    expect(result.success).toBe(false);
    expect(result.errors.join('\n')).toMatch(/links outside the project/);
  });

  it('still initialises a plain project', async () => {
    const result = await executeInit(initOptions());
    expect(result.success).toBe(true);
    expect(existsSync(join(project, '.claude', 'settings.json'))).toBe(true);
    expect(existsSync(join(project, 'CLAUDE.md'))).toBe(true);
  });

  it('still initialises when a link stays inside the project', async () => {
    mkdirSync(join(project, 'dotclaude'), { recursive: true });
    symlinkSync(join(project, 'dotclaude'), join(project, '.claude'));
    const result = await executeInit(initOptions());
    expect(result.success).toBe(true);
    expect(existsSync(join(project, 'dotclaude', 'settings.json'))).toBe(true);
  });
});

describe('other project writers do not follow links out of the project', () => {
  it('init leaves an outside file alone when the install manifest is a link to it', async () => {
    mkdirSync(join(project, '.claude-flow'), { recursive: true });
    symlinkSync(join(outside, 'precious.txt'), join(project, '.claude-flow', 'install-manifest.json'));
    const before = snapshotOutside();
    await executeInit(initOptions());
    expect(snapshotOutside()).toBe(before);
  });

  it('grok init refuses a .grok that links out of the project', () => {
    symlinkSync(outside, join(project, '.grok'));
    const before = snapshotOutside();
    const result = executeGrokInit({ targetDir: project, force: true, docs: false, homeDir: join(root, 'home') });
    expect(snapshotOutside()).toBe(before);
    expect(result.success).toBe(false);
  });

  it('antigravity init refuses an .agents that links out of the project', () => {
    symlinkSync(outside, join(project, '.agents'));
    const before = snapshotOutside();
    const result = executeAntigravityInit({ targetDir: project, force: true });
    expect(snapshotOutside()).toBe(before);
    expect(result.success).toBe(false);
  });

  it('antigravity init refuses a link planted inside an existing skill directory', () => {
    const skill = ANTIGRAVITY_SKILLS[0];
    mkdirSync(join(project, '.agents', 'skills', skill), { recursive: true });
    symlinkSync(join(outside, 'precious.txt'), join(project, '.agents', 'skills', skill, 'SKILL.md'));
    const before = snapshotOutside();
    const result = executeAntigravityInit({ targetDir: project, force: true });
    expect(snapshotOutside()).toBe(before);
    expect(result.success).toBe(false);
  });

  it('repin skips files reached through a .claude that links out of the project', () => {
    writeFileSync(join(outside, 'settings.json'), '{"x":"npx ruflo@latest mcp start"}\n');
    symlinkSync(outside, join(project, '.claude'));
    const before = snapshotOutside();
    const report = repinProject(project, { version: '9.9.9' });
    expect(snapshotOutside()).toBe(before);
    expect(report.files.find((f) => f.file === '.claude/settings.json')?.status).toBe('skipped');
  });

  it('the memory sidecar is not written through a .claude-flow link (doctor path)', () => {
    symlinkSync(outside, join(project, '.claude-flow'));
    const before = snapshotOutside();
    recordMemoryPackagePath(project, 'doctor');
    expect(snapshotOutside()).toBe(before);
  });
});

describe('upgrade does not write through links that leave the project', () => {
  it('refuses .claude/helpers linked out of the project', async () => {
    expect((await executeInit(initOptions())).success).toBe(true);
    rmSync(join(project, '.claude', 'helpers'), { recursive: true, force: true });
    symlinkSync(outside, join(project, '.claude', 'helpers'));
    const before = snapshotOutside();
    const result = await executeUpgrade(project, true, 'keep' as any);
    expect(snapshotOutside()).toBe(before);
    expect(result.success).toBe(false);
  });

  it('refuses a skills directory linked out of the project on --add-missing', async () => {
    expect((await executeInit(initOptions())).success).toBe(true);
    rmSync(join(project, '.claude', 'skills'), { recursive: true, force: true });
    symlinkSync(outside, join(project, '.claude', 'skills'));
    const before = snapshotOutside();
    await executeUpgradeWithMissing(project, false);
    expect(snapshotOutside()).toBe(before);
  });
});

describe('helper refresh does not write through links that leave the project', () => {
  function signedSource(version: string): { sourceDir: string; pubkeyPem: string } {
    const sourceDir = mkdtempSync(join(root, 'src-'));
    const content = '// NEW helper\n';
    writeFileSync(join(sourceDir, 'hook-handler.cjs'), content);
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const manifest = { version, files: { 'hook-handler.cjs': sha256Hex(content) } };
    const signature = edSign(null, canonicalManifestBytes(manifest), privateKey).toString('base64');
    writeFileSync(join(sourceDir, 'helpers.manifest.json'), JSON.stringify({ manifest, signature, algorithm: 'ed25519' }));
    return { sourceDir, pubkeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  }

  it('leaves an outside directory alone when .claude/helpers links to it', async () => {
    writeFileSync(join(outside, 'hook-handler.cjs'), '// outside, old\n');
    mkdirSync(join(project, '.claude'), { recursive: true });
    symlinkSync(outside, join(project, '.claude', 'helpers'));
    const before = snapshotOutside();
    const { sourceDir, pubkeyPem } = signedSource('99.0.0');
    const res = await autoRefreshHelpersIfStale(project, {
      versionOverride: '99.0.0', sourceDirOverride: sourceDir, pubkeyPemOverride: pubkeyPem,
    });
    expect(res.refreshed).toBe(false);
    expect(snapshotOutside()).toBe(before);
  });

  it('leaves an outside directory alone when .claude links to it', async () => {
    mkdirSync(join(outside, 'helpers'), { recursive: true });
    writeFileSync(join(outside, 'helpers', 'hook-handler.cjs'), '// outside, old\n');
    symlinkSync(outside, join(project, '.claude'));
    const before = snapshotOutside();
    const { sourceDir, pubkeyPem } = signedSource('99.0.0');
    const res = await autoRefreshHelpersIfStale(project, {
      versionOverride: '99.0.0', sourceDirOverride: sourceDir, pubkeyPemOverride: pubkeyPem,
    });
    expect(res.refreshed).toBe(false);
    expect(snapshotOutside()).toBe(before);
    expect(statSync(join(outside, 'helpers')).isDirectory()).toBe(true);
  });
});
