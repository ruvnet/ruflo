/**
 * Google Antigravity CLI (`agy`) host init.
 *
 * agy reads a project's `.agents/` folder: `hooks.json` (named hook sets),
 * `rules/*.md`, `skills/`. This writes:
 *   - .agents/ruflo/ruflo-hook.cjs — the same hook shim the ruflo-core plugin
 *     ships, which understands agy's event shape (toolCall/CommandLine/Path)
 *   - .agents/hooks.json — a `ruflo` hook set (other sets are kept)
 *   - .agents/rules/ruflo.md — what Ruflo provides and how to call it
 *   - .agents/skills/<name>/ — Ruflo's core skills (same SKILL.md format)
 *
 * agy's MCP servers are user-level only (`agy mcp add` writes
 * ~/.gemini/config/mcp_config.json), so registering the Ruflo server is opt-in
 * (`registerMcp`), and otherwise the exact command is returned for the caller
 * to print. Verified against agy 1.5.25.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rufloMcpLaunch, type GrokMcpLaunch } from './grok-generator.js';
import { SKILLS_MAP } from './executor.js';
import { assertProjectTreeWritable, assertProjectWritePath } from './project-write-guard.js';

/** Skills copied to .agents/skills/ (agy reads the same SKILL.md format). */
export const ANTIGRAVITY_SKILLS: readonly string[] = [...SKILLS_MAP.core, ...SKILLS_MAP.ecosystem];

export interface AntigravityInitOptions {
  targetDir: string;
  force?: boolean;
  dryRun?: boolean;
  /** Run `agy mcp add ruflo …` (writes the user's ~/.gemini config). */
  registerMcp?: boolean;
  /** Copy Ruflo's core skills to .agents/skills/ (default true). */
  skills?: boolean;
  /** Test seam: the agy executable. */
  agyBin?: string;
  /** Test seam: the folder holding the packaged skills. */
  skillsSourceDir?: string;
}

export interface AntigravityMcpResult {
  action: 'registered' | 'not-requested' | 'failed' | 'would-register';
  /** argv for `agy mcp add` */
  command: string[];
  error?: string;
}

export interface AntigravityInitResult {
  success: boolean;
  dryRun: boolean;
  filesCreated: string[];
  filesSkipped: string[];
  errors: string[];
  mcp: AntigravityMcpResult;
}

/** The hook set name in .agents/hooks.json. */
export const ANTIGRAVITY_HOOK_SET = 'ruflo';

/** agy's file-writing tools (as its own Claude Code import maps Write|Edit|MultiEdit). */
export const ANTIGRAVITY_FILE_TOOLS = 'write_to_file|write_file|replace_file_content|edit_file|multi_replace_file_content';

const SHIM_RELATIVE = ['.agents', 'ruflo', 'ruflo-hook.cjs'];

/** Root of the installed @claude-flow/cli package (holds templates/antigravity). */
export function antigravityTemplatesRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const c of [path.resolve(here, '../../..'), path.resolve(here, '../..')]) {
    const dir = path.join(c, 'templates', 'antigravity');
    if (fs.existsSync(path.join(dir, 'ruflo-hook.cjs'))) return dir;
  }
  return path.join(path.resolve(here, '../../..'), 'templates', 'antigravity');
}

/**
 * A hook command that finds .agents/ruflo/ruflo-hook.cjs from the hook's cwd
 * upward (agy runs workspace hooks from the workspace root; a session started
 * in a subfolder still finds it), then runs one shim subcommand. `node -e`
 * only: no shell syntax, so the same string works under sh and cmd.exe. A
 * missing shim exits 0 so agy never blocks a tool call on it.
 */
export function antigravityHookCommand(subcommand: string, extraArgs: string[] = []): string {
  if (!/^[a-z-]+$/.test(subcommand)) throw new Error(`invalid hook subcommand: ${subcommand}`);
  for (const a of extraArgs) if (!/^[a-z0-9-]+$/i.test(a)) throw new Error(`invalid hook argument: ${a}`);
  const argv = ['x', subcommand, ...extraArgs].map((a) => `'${a}'`).join(',');
  return 'node -e "const p=require(\'path\'),fs=require(\'fs\');let d=process.cwd(),f;' +
    `for(;;){f=p.join(d,${SHIM_RELATIVE.map((s) => `'${s}'`).join(',')});if(fs.existsSync(f))break;` +
    'const u=p.dirname(d);if(u===d)process.exit(0);d=u}' +
    `process.argv=[process.argv[0],${argv}];require(f)"`;
}

/** The `ruflo` hook set, in agy's hooks.json shape. */
export function antigravityHookSet(): Record<string, unknown> {
  const hook = (sub: string, extra: string[] = []) => [{ type: 'command', command: antigravityHookCommand(sub, extra), timeout: 30 }];
  return {
    PreToolUse: [
      { matcher: 'run_command', hooks: hook('modify-bash') },
      { matcher: ANTIGRAVITY_FILE_TOOLS, hooks: hook('modify-file') },
    ],
    PostToolUse: [
      { matcher: 'run_command', hooks: hook('post-command') },
      { matcher: ANTIGRAVITY_FILE_TOOLS, hooks: hook('post-edit') },
    ],
    Stop: hook('session-end', ['--generate-summary', 'true', '--persist-state', 'true', '--export-metrics', 'true']),
  };
}

/** Merge the ruflo set into an existing hooks.json, keeping every other set. */
export function mergeAntigravityHooks(existing: string | null): string {
  let doc: Record<string, unknown> = {};
  if (existing && existing.trim()) {
    const parsed = JSON.parse(existing.replace(/^﻿/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('.agents/hooks.json is not a JSON object');
    }
    doc = parsed as Record<string, unknown>;
  }
  doc[ANTIGRAVITY_HOOK_SET] = antigravityHookSet();
  return JSON.stringify(doc, null, 2) + '\n';
}

export function antigravityRules(launch: GrokMcpLaunch): string {
  return `---
description: Ruflo in this project — memory, swarms and learning hooks; how to reach its MCP tools
---

# Ruflo

This project uses Ruflo (\`npx ruflo@latest\`) for multi-agent coordination,
memory and learning. Ruflo coordinates; you still do the work with your own
tools.

- **Hooks**: \`.agents/hooks.json\` (hook set \`ruflo\`) records shell commands,
  file edits and session ends so Ruflo can learn routing and patterns. The
  hooks never block a tool call.
- **MCP tools**: when the \`ruflo\` MCP server is registered (\`agy mcp list\`),
  use \`memory_search\` / \`memory_store\` before and after non-trivial work,
  \`hooks_route\` to pick an agent type, and \`swarm_init\` / \`agent_spawn\` for
  multi-agent tasks. Register it with:
  \`agy mcp add ruflo -- ${[launch.command, ...launch.args].join(' ')}\`
- **CLI**: everything is also available as \`npx ruflo@latest <command>\`
  (\`memory search -q "…"\`, \`swarm init\`, \`doctor\`).
`;
}

/** argv for registering the Ruflo MCP server with agy. */
export function antigravityMcpAddArgs(launch: GrokMcpLaunch): string[] {
  return ['mcp', 'add', 'ruflo', '--', launch.command, ...launch.args];
}

export function executeAntigravityInit(options: AntigravityInitOptions): AntigravityInitResult {
  const { targetDir, force = false, dryRun = false } = options;
  const result: AntigravityInitResult = {
    success: true, dryRun, filesCreated: [], filesSkipped: [], errors: [],
    mcp: { action: 'not-requested', command: [] },
  };
  const launch = rufloMcpLaunch();
  result.mcp.command = ['agy', ...antigravityMcpAddArgs(launch)];

  const write = (rel: string[], content: string, overwrite: boolean) => {
    const file = path.join(targetDir, ...rel);
    assertProjectWritePath(targetDir, file);
    if (fs.existsSync(file) && !overwrite) { result.filesSkipped.push(file); return; }
    result.filesCreated.push(file);
    if (dryRun) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };

  try {
    const shimSource = path.join(antigravityTemplatesRoot(), 'ruflo-hook.cjs');
    // The shim is Ruflo's own file: always refresh it so hooks.json and the
    // shim stay in step after an upgrade.
    write(SHIM_RELATIVE, fs.readFileSync(shimSource, 'utf-8'), true);

    const hooksFile = path.join(targetDir, '.agents', 'hooks.json');
    const existing = fs.existsSync(hooksFile) ? fs.readFileSync(hooksFile, 'utf-8') : null;
    // Merging replaces only the `ruflo` set, so it is safe without --force.
    write(['.agents', 'hooks.json'], mergeAntigravityHooks(existing), true);

    write(['.agents', 'rules', 'ruflo.md'], antigravityRules(launch), force);

    if (options.skills !== false) {
      // Packaged skills live in <package>/.claude/skills (templates/antigravity/../..).
      const source = options.skillsSourceDir
        ?? path.join(antigravityTemplatesRoot(), '..', '..', '.claude', 'skills');
      for (const name of ANTIGRAVITY_SKILLS) {
        const from = path.join(source, name);
        if (!fs.existsSync(path.join(from, 'SKILL.md'))) continue;
        const to = path.join(targetDir, '.agents', 'skills', name);
        assertProjectTreeWritable(targetDir, to);
        if (fs.existsSync(to) && !force) { result.filesSkipped.push(to); continue; }
        result.filesCreated.push(to);
        if (!dryRun) fs.cpSync(from, to, { recursive: true, force: true });
      }
    }
  } catch (err) {
    result.success = false;
    result.errors.push(err instanceof Error ? err.message : String(err));
    return result;
  }

  if (options.registerMcp) {
    if (dryRun) {
      result.mcp.action = 'would-register';
    } else {
      const bin = options.agyBin ?? 'agy';
      const r = spawnSync(bin, antigravityMcpAddArgs(launch), {
        encoding: 'utf-8', timeout: 30_000, shell: process.platform === 'win32',
      });
      if (r.status === 0) {
        result.mcp.action = 'registered';
      } else {
        result.mcp.action = 'failed';
        result.mcp.error = (r.error?.message || r.stderr || r.stdout || `exit ${r.status}`).trim();
      }
    }
  }
  return result;
}
