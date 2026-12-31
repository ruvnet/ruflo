/**
 * cleanup (#5270): decide which files under `.claude/` ruflo may remove.
 *
 * Two sources, both conservative:
 *   1. The install manifest init wrote (`.claude-flow/install-manifest.json`).
 *      A listed file is removed only while its SHA-256 still matches what init
 *      wrote; an edited file is kept and reported.
 *   2. Opt-in (`--prune-templates`), for installs that predate the manifest:
 *      an agent/skill/command file byte-identical to the template this CLI
 *      version ships. Anything else is listed as kept.
 *
 * The manifest is untrusted input to a delete (a cloned repo can ship one), so
 * every path is checked: relative POSIX only, no `..`, NUL or backslash, no
 * symlink anywhere on the way, inside the project, and within the few places
 * init writes whole files.
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { sha256File, type InstallManifest } from '../init/install-manifest.js';
import { renderPinnedBytes } from '../init/pinning.js';

export const TEMPLATE_TYPES = ['agents', 'skills', 'commands'] as const;
type TemplateType = (typeof TEMPLATE_TYPES)[number];

/** Directories init fills with whole files; cleanup prunes inside them only. */
const MANAGED_PREFIXES = TEMPLATE_TYPES.map((t) => `.claude/${t}/`);
/** Single files init writes whole (CLAUDE.md is listed only when init created it). */
const MANAGED_FILES = ['.claude/statusline.sh', '.claude/statusline.mjs', 'CLAUDE.md'];
/** Removed wholesale by cleanup already; their manifest entries need no hash check. */
const WHOLESALE_PREFIXES = ['.claude-flow/', '.claude/helpers/'];

export type ResolvedPath =
  | { kind: 'ok'; rel: string; abs: string }
  | { kind: 'missing'; rel: string }
  | { kind: 'rejected'; rel: string; reason: string };

export interface ProjectFilePlan {
  /** Recorded by init and unmodified: removed with --force. */
  remove: string[];
  /** Recorded by init but changed since: kept. */
  modified: string[];
  /** Recorded by init but already gone. */
  missing: string[];
  /** Manifest entries refused before any delete. */
  rejected: Array<{ path: string; reason: string }>;
  /** Not in the manifest, byte-identical to a shipped template. */
  templateIdentical: string[];
  /** Not in the manifest and not identical to a template: kept. */
  kept: string[];
  /** Whether the template comparison ran (it needs --prune-templates and a safe template dir). */
  templatesChecked: boolean;
  /** Why the comparison did not run although --prune-templates was given. */
  templatesSkippedReason?: string;
}

function within(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/** Validate one untrusted project-relative path. Never follows a symlink. */
export function resolveProjectPath(root: string, rel: unknown): ResolvedPath {
  const shown = typeof rel === 'string' ? rel : String(rel);
  const reject = (reason: string): ResolvedPath => ({ kind: 'rejected', rel: shown, reason });
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 4096) return reject('not a path');
  if (rel.includes('\0')) return reject('contains NUL');
  if (rel.includes('\\')) return reject('contains a backslash');
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return reject('absolute path');
  const segments = rel.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return reject('contains an empty, . or .. segment');

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return reject('project root unreadable');
  }
  const expected = path.join(realRoot, ...segments);
  if (!within(realRoot, expected) || expected === realRoot) return reject('outside the project');

  // lstat every component: a symlinked directory on the way would redirect the delete.
  let current = realRoot;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return { kind: 'missing', rel };
    }
    if (stat.isSymbolicLink()) return reject('symlink');
    const last = i === segments.length - 1;
    if (!last && !stat.isDirectory()) return reject('not a directory on the way');
    if (last && !stat.isFile()) return reject('not a regular file');
  }
  try {
    if (fs.realpathSync(current) !== expected) return reject('resolves elsewhere');
  } catch {
    return { kind: 'missing', rel };
  }
  return { kind: 'ok', rel, abs: expected };
}

function isManaged(rel: string): boolean {
  return MANAGED_FILES.includes(rel) || MANAGED_PREFIXES.some((p) => rel.startsWith(p));
}

/**
 * Find the `.claude/` directory this CLI ships its templates in. Only the
 * package itself counts, never a cwd-relative fallback: comparing a project's
 * files against themselves would call every one of them identical. Refused
 * when it is (or overlaps) the project's own `.claude` directory, e.g. cleanup
 * run in the CLI package's own checkout. A local install under the project's
 * `node_modules` is fine.
 */
export function locateTemplateRoot(projectRoot: string, startDir = path.dirname(fileURLToPath(import.meta.url))): { root: string | null; reason?: string } {
  let dir = startDir;
  for (let i = 0; i < 8; i++) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8')) as { name?: string };
      if (pkg.name === '@claude-flow/cli') {
        const candidate = path.join(dir, '.claude');
        if (!fs.existsSync(candidate)) return { root: null, reason: `this CLI ships no templates (${candidate} is missing)` };
        const realCandidate = fs.realpathSync(candidate);
        let projectClaude = path.join(fs.realpathSync(projectRoot), '.claude');
        try { projectClaude = fs.realpathSync(projectClaude); } catch { /* no .claude yet */ }
        if (within(projectClaude, realCandidate) || within(realCandidate, projectClaude)) {
          return { root: null, reason: 'the templates are this project\'s own .claude directory, so every file would match itself' };
        }
        return { root: realCandidate };
      }
    } catch { /* keep walking */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { root: null, reason: 'the @claude-flow/cli package directory was not found' };
}

export function findTemplateRoot(projectRoot: string, startDir?: string): string | null {
  return locateTemplateRoot(projectRoot, startDir).root;
}

function listFiles(root: string, type: TemplateType): string[] {
  const base = path.join(root, '.claude', type);
  const out: string[] = [];
  const walk = (abs: string, rel: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) continue; // never followed, never removed
      if (entry.isDirectory()) walk(path.join(abs, entry.name), childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  try {
    if (fs.lstatSync(base).isDirectory()) walk(base, `.claude/${type}`);
  } catch { /* absent */ }
  return out;
}

function matchesTemplate(abs: string, templateFile: string): boolean {
  try {
    if (!fs.lstatSync(templateFile).isFile()) return false;
    const actual = fs.readFileSync(abs);
    const raw = fs.readFileSync(templateFile);
    return actual.equals(raw) || actual.equals(renderPinnedBytes(raw));
  } catch {
    return false;
  }
}

export interface PlanOptions {
  pruneTemplates?: boolean;
  /** Override the shipped template root (tests). `null` disables the comparison. */
  templateRoot?: string | null;
}

/** Work out what cleanup may remove under `.claude/` (and a CLAUDE.md init created). Reads only. */
export function planProjectFiles(root: string, manifest: InstallManifest | null, options: PlanOptions = {}): ProjectFilePlan {
  const plan: ProjectFilePlan = {
    remove: [], modified: [], missing: [], rejected: [], templateIdentical: [], kept: [], templatesChecked: false,
  };
  const listed = new Set<string>();

  for (const entry of manifest?.files ?? []) {
    listed.add(entry.path);
    if (WHOLESALE_PREFIXES.some((p) => entry.path.startsWith(p))) continue;
    if (!isManaged(entry.path)) {
      plan.rejected.push({ path: entry.path, reason: 'not a place init writes whole files' });
      continue;
    }
    const resolved = resolveProjectPath(root, entry.path);
    if (resolved.kind === 'rejected') plan.rejected.push({ path: resolved.rel, reason: resolved.reason });
    else if (resolved.kind === 'missing') plan.missing.push(resolved.rel);
    else if (sha256File(resolved.abs) === entry.sha256) plan.remove.push(resolved.rel);
    else plan.modified.push(resolved.rel);
  }

  let templateRoot: string | null = null;
  if (options.pruneTemplates) {
    const located = options.templateRoot === undefined ? locateTemplateRoot(root) : { root: options.templateRoot, reason: 'disabled' };
    templateRoot = located.root;
    if (!templateRoot) plan.templatesSkippedReason = located.reason;
  }
  plan.templatesChecked = templateRoot !== null;

  for (const type of TEMPLATE_TYPES) {
    for (const rel of listFiles(root, type)) {
      if (listed.has(rel)) continue;
      const resolved = templateRoot ? resolveProjectPath(root, rel) : null;
      const sub = rel.slice(`.claude/${type}/`.length).split('/');
      if (resolved?.kind === 'ok' && templateRoot && matchesTemplate(resolved.abs, path.join(templateRoot, type, ...sub))) {
        plan.templateIdentical.push(rel);
      } else {
        plan.kept.push(rel);
      }
    }
  }
  return plan;
}

/**
 * Delete the planned files, re-validating each path first, then remove the
 * directories under `.claude/agents|skills|commands` those deletes left empty.
 * The three roots themselves always stay (#1557).
 */
export function removeProjectFiles(root: string, rels: string[]): { removed: string[]; failed: Array<{ path: string; reason: string }> } {
  const removed: string[] = [];
  const failed: Array<{ path: string; reason: string }> = [];
  const touchedDirs = new Set<string>();

  for (const rel of rels) {
    const resolved = resolveProjectPath(root, rel);
    if (resolved.kind !== 'ok') {
      failed.push({ path: rel, reason: resolved.kind === 'missing' ? 'already gone' : resolved.reason });
      continue;
    }
    try {
      fs.unlinkSync(resolved.abs);
      removed.push(rel);
      touchedDirs.add(path.posix.dirname(rel));
    } catch (err) {
      failed.push({ path: rel, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const keepRoots = new Set(['.', '.claude', ...TEMPLATE_TYPES.map((t) => `.claude/${t}`)]);
  // Deepest first, so a parent is checked after its children are gone.
  const ordered = [...touchedDirs].sort((a, b) => b.split('/').length - a.split('/').length);
  for (const start of ordered) {
    let dir = start;
    while (!keepRoots.has(dir) && MANAGED_PREFIXES.some((p) => `${dir}/`.startsWith(p))) {
      const abs = path.join(root, ...dir.split('/'));
      try {
        const stat = fs.lstatSync(abs);
        if (!stat.isDirectory() || fs.readdirSync(abs).length > 0) break;
        fs.rmdirSync(abs);
      } catch {
        break;
      }
      dir = path.posix.dirname(dir);
    }
  }
  return { removed, failed };
}
