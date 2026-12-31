/**
 * Command Code host init (`ruflo init --commandcode`).
 *
 * Writes a project-scoped Command Code surface (or the user-level surface with
 * `--commandcode-user`):
 *   - `.mcp.json` — merges the `ruflo` MCP server (project) / `~/.commandcode/mcp.json` (user)
 *   - `.commandcode/settings.json` — merges the Ruflo hook set (PreToolUse,
 *     PostToolUse, Stop, SessionStart) using a shim that understands Command
 *     Code's hook payloads; other keys and hooks are kept
 *   - `.commandcode/ruflo/ruflo-hook.cjs` — the shared hook shim
 *   - `.commandcode/agents/` — ruflo-architect / coder / tester / reviewer
 *   - `.commandcode/skills/` — Ruflo core skills + agent-teams-commandcode
 *   - `.commandcode/ruflo-rules.md` + `@` import in AGENTS.md (project memory)
 *   - `scripts/` — host-agnostic team bus CLI fallback
 *   - `docs/commandcode/README.md` — operator guide
 *
 * Everything existing is merged rather than overwritten: unrelated MCP servers,
 * settings keys/hooks and memory content survive. Ruflo-owned entries are
 * replaced on re-run, never duplicated.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertProjectTreeWritable, assertProjectWritePath } from './project-write-guard.js';
import { rufloMcpLaunch, type McpLaunch } from './host-mcp-launch.js';

/**
 * Skills copied into Command Code's skills directory. Mirrors SKILLS_MAP.core,
 * minus `skill-builder` (Command Code ships its own bundled `skill-builder`
 * skill; a copied copy would shadow it), plus the Command Code team skill.
 */
export const COMMANDCODE_SKILLS: readonly string[] = [
  'swarm-orchestration',
  'swarm-advanced',
  'hooks-automation',
  'pair-programming',
  'verification-quality',
  'agent-teams-commandcode',
];

export interface CommandCodeInitOptions {
  targetDir: string;
  force?: boolean;
  dryRun?: boolean;
  /** Copy docs/commandcode/README.md (default true). */
  docs?: boolean;
  /** Copy Ruflo skills to .commandcode/skills/ (default true). */
  skills?: boolean;
  /** Install the user-level surface under ~/.commandcode instead of the project. */
  userLevel?: boolean;
  /** Home directory for the user-level surface (tests). */
  homeDir?: string;
  /** Test seam: override the MCP launch description. */
  mcpLaunch?: McpLaunch;
  /** Test seam: packaged skills source dir. */
  skillsSourceDir?: string;
  /** Test seam: templates/commandcode dir. */
  templatesRoot?: string;
}

export interface CommandCodeInitResult {
  success: boolean;
  dryRun: boolean;
  userLevel: boolean;
  /** Files written (or, in a dry run, that would be written) */
  filesCreated: string[];
  filesSkipped: string[];
  errors: string[];
  mcp: McpLaunch;
  /** Path of the merged settings file (.commandcode/settings.json or ~/.commandcode/settings.json) */
  hooksFile: string;
  /** Path of the merged MCP config (.mcp.json or ~/.commandcode/mcp.json) */
  mcpFile: string;
  /** Path of the generated host doctrine */
  rulesFile: string;
}

/** Root of the installed @claude-flow/cli package (holds templates/commandcode). */
export function commandCodeTemplatesRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../..'), // dist/src/init → package root
    path.resolve(here, '../..'), // src/init → package root
  ];
  for (const c of candidates) {
    const dir = path.join(c, 'templates', 'commandcode');
    if (fs.existsSync(path.join(dir, 'docs', 'README.md'))) return dir;
  }
  return path.join(candidates[1], 'templates', 'commandcode');
}

/** Quote a path for the host shell (POSIX single quotes / cmd double quotes). */
function shellQuotePath(file: string): string {
  if (process.platform === 'win32') return `"${file.replace(/"/g, '""')}"`;
  return `'${file.replace(/'/g, `'\\''`)}'`;
}

/**
 * A hook command that finds `.commandcode/ruflo/ruflo-hook.cjs` from the
 * project directory upward and runs one shim subcommand. With `shimPath`
 * (user-level config, where there is no project-relative shim), invokes that
 * absolute path directly. `node -e` bootstrap only: no shell syntax, so the
 * same string works under sh and cmd.exe. A missing shim exits 0 so Command
 * Code never blocks a tool call on it.
 */
export function commandCodeHookCommand(subcommand: string, extraArgs: string[] = [], shimPath?: string): string {
  if (!/^[a-z-]+$/.test(subcommand)) throw new Error(`invalid hook subcommand: ${subcommand}`);
  for (const a of extraArgs) if (!/^[a-z0-9-]+$/i.test(a)) throw new Error(`invalid hook argument: ${a}`);
  if (shimPath) {
    return `node ${shellQuotePath(shimPath)} ${subcommand}${extraArgs.length ? ' ' + extraArgs.join(' ') : ''}`;
  }
  const argv = ['x', subcommand, ...extraArgs].map((a) => `'${a}'`).join(',');
  return 'node -e "const p=require(\'path\'),fs=require(\'fs\');let d=process.env.COMMANDCODE_PROJECT_DIR||process.cwd(),f;' +
    'for(;;){f=p.join(d,\'.commandcode\',\'ruflo\',\'ruflo-hook.cjs\');if(fs.existsSync(f))break;' +
    'const u=p.dirname(d);if(u===d)process.exit(0);d=u}' +
    `process.argv=[process.argv[0],${argv}];require(f)"`;
}

/** The Ruflo hook set in Command Code settings.json shape. */
export function commandCodeHookSet(shimPath?: string): Record<string, unknown[]> {
  const entries = (sub: string, extra: string[] = []) => [
    { type: 'command', command: commandCodeHookCommand(sub, extra, shimPath), timeout: 30 },
  ];
  return {
    PreToolUse: [
      { matcher: 'shell', hooks: entries('modify-bash') },
      { matcher: 'write|edit', hooks: entries('modify-file') },
    ],
    PostToolUse: [
      { matcher: 'shell', hooks: entries('post-command') },
      { matcher: 'write|edit', hooks: entries('post-edit') },
    ],
    Stop: [
      {
        hooks: entries('session-end', ['--generate-summary', 'true', '--persist-state', 'true', '--export-metrics', 'true']),
      },
    ],
    SessionStart: [{ hooks: entries('session-restore') }],
  };
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonObject(text: string, label: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`${label} is not valid JSON: ${(e as Error).message.split('\n')[0]}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`${label} is not a JSON object`);
  return parsed;
}

/** A hook entry is Ruflo's when its command invokes our shim. */
function isRufloHookEntry(entry: unknown): boolean {
  return isPlainObject(entry) && typeof entry.command === 'string' && entry.command.includes('ruflo-hook.cjs');
}

/**
 * Drop Ruflo's hook entries from one HookDefinition. Keeps unrelated hooks in
 * the same group; drops the group only when nothing else remains in it.
 */
function stripRufloHooks(definition: unknown): unknown | null {
  if (!isPlainObject(definition)) return definition;
  const hooks = Array.isArray(definition.hooks) ? definition.hooks : null;
  if (!hooks) return definition;
  const kept = hooks.filter((h) => !isRufloHookEntry(h));
  if (kept.length === hooks.length) return definition;
  if (kept.length === 0) return null;
  return { ...definition, hooks: kept };
}

/** Merge the Ruflo hook set into an existing Command Code settings.json. */
export function mergeCommandCodeSettings(
  existing: string | null,
  hookSet: Record<string, unknown[]>,
  label = '.commandcode/settings.json',
): string {
  let doc: JsonObject = {};
  if (existing && existing.trim()) {
    doc = parseJsonObject(existing, label);
    if (doc.hooks !== undefined && !isPlainObject(doc.hooks)) {
      throw new Error(`${label}: hooks is not a JSON object`);
    }
  }
  const hooks: JsonObject = isPlainObject(doc.hooks) ? { ...doc.hooks } : {};
  for (const [event, defs] of Object.entries(hookSet)) {
    const current = Array.isArray(hooks[event]) ? hooks[event] : [];
    const cleaned = current
      .map((definition) => stripRufloHooks(definition))
      .filter((definition) => definition !== null);
    hooks[event] = [...cleaned, ...defs];
  }
  doc.hooks = hooks;
  return JSON.stringify(doc, null, 2) + '\n';
}

/** Merge the Ruflo MCP server into an existing Command Code MCP config. */
export function mergeCommandCodeMcp(existing: string | null, launch: McpLaunch, label = '.mcp.json'): string {
  let doc: JsonObject = {};
  if (existing && existing.trim()) {
    doc = parseJsonObject(existing, label);
    if (doc.mcpServers !== undefined && !isPlainObject(doc.mcpServers)) {
      throw new Error(`${label}: mcpServers is not a JSON object`);
    }
  }
  const servers: JsonObject = isPlainObject(doc.mcpServers) ? { ...doc.mcpServers } : {};
  servers.ruflo = {
    transport: 'stdio',
    enabled: true,
    command: launch.command,
    args: [...launch.args],
    env: { CLAUDE_FLOW_MCP_TRANSPORT: 'stdio' },
  };
  doc.mcpServers = servers;
  return JSON.stringify(doc, null, 2) + '\n';
}

/** Append the `@` import line to AGENTS.md memory if it is not there yet. */
export function mergeCommandCodeMemory(existing: string | null, importLine: string): string {
  const line = importLine.trim();
  if (existing !== null) {
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(line)) return existing;
    const sep = existing.length === 0 ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    return `${existing}${sep}${line}\n`;
  }
  return `# Memory\n\n${line}\n`;
}

/** Fill the host doctrine placeholders. */
export function materializeCommandCodeRules(template: string, launch: McpLaunch, teamBusCmd: string): string {
  const mcpCmd = [launch.command, ...launch.args].join(' ');
  return template.replaceAll('{{RUFLO_MCP_CMD}}', mcpCmd).replaceAll('{{TEAM_BUS_CMD}}', teamBusCmd);
}

// ---------------------------------------------------------------------------
// File writing
// ---------------------------------------------------------------------------

interface WriteContext {
  /** Guard root: every write must stay inside it. */
  root: string;
  force: boolean;
  dryRun: boolean;
  created: string[];
  skipped: string[];
  errors: string[];
}

function writeFileAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf-8');
  fs.renameSync(tmp, file);
}

/**
 * Write `content` to `file`. Returns without writing when the file exists and
 * either `overwrite` is false or the content is already identical.
 */
function writeText(ctx: WriteContext, file: string, content: string, overwrite: boolean): void {
  assertProjectWritePath(ctx.root, file);
  const exists = fs.existsSync(file);
  if (exists && !overwrite) {
    ctx.skipped.push(file);
    return;
  }
  if (exists) {
    try {
      if (fs.readFileSync(file, 'utf-8') === content) {
        ctx.skipped.push(file);
        return;
      }
    } catch {
      /* unreadable existing file: rewrite it */
    }
  }
  ctx.created.push(file);
  if (ctx.dryRun) return;
  writeFileAtomic(file, content);
}

function copyFileText(ctx: WriteContext, src: string, dest: string, overwrite: boolean): void {
  writeText(ctx, dest, fs.readFileSync(src, 'utf-8'), overwrite);
}

function copyDir(ctx: WriteContext, srcDir: string, destDir: string): void {
  assertProjectTreeWritable(ctx.root, destDir);
  if (fs.existsSync(destDir) && !ctx.force) {
    ctx.skipped.push(destDir);
    return;
  }
  ctx.created.push(destDir);
  if (ctx.dryRun) return;
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true, force: true });
}

export function executeCommandCodeInit(options: CommandCodeInitOptions): CommandCodeInitResult {
  const { targetDir, force = false, dryRun = false, docs = true, skills = true, userLevel = false } = options;
  const home = options.homeDir || os.homedir();
  const templatesRoot = options.templatesRoot ?? commandCodeTemplatesRoot();
  const root = userLevel ? path.join(home, '.commandcode') : targetDir;
  const ctx: WriteContext = { root, force, dryRun, created: [], skipped: [], errors: [] };
  const mcp = options.mcpLaunch ?? rufloMcpLaunch();

  const layout = {
    settings: userLevel ? path.join(root, 'settings.json') : path.join(targetDir, '.commandcode', 'settings.json'),
    mcp: userLevel ? path.join(root, 'mcp.json') : path.join(targetDir, '.mcp.json'),
    shim: userLevel ? path.join(root, 'ruflo', 'ruflo-hook.cjs') : path.join(targetDir, '.commandcode', 'ruflo', 'ruflo-hook.cjs'),
    agentsDir: userLevel ? path.join(root, 'agents') : path.join(targetDir, '.commandcode', 'agents'),
    skillsDir: userLevel ? path.join(root, 'skills') : path.join(targetDir, '.commandcode', 'skills'),
    rules: userLevel ? path.join(root, 'ruflo-rules.md') : path.join(targetDir, '.commandcode', 'ruflo-rules.md'),
    scriptsDir: userLevel ? path.join(root, 'ruflo', 'scripts') : path.join(targetDir, 'scripts'),
    docsFile: userLevel ? path.join(root, 'ruflo', 'docs', 'README.md') : path.join(targetDir, 'docs', 'commandcode', 'README.md'),
  };
  const memoryFile = userLevel
    ? path.join(root, 'AGENTS.md')
    : fs.existsSync(path.join(targetDir, 'AGENTS.md'))
      ? path.join(targetDir, 'AGENTS.md')
      : path.join(targetDir, '.commandcode', 'AGENTS.md');
  const importLine = userLevel ? '@~/.commandcode/ruflo-rules.md' : '@.commandcode/ruflo-rules.md';
  const label = (file: string): string => {
    const rel = path.relative(root, file);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
  };

  const done = (): CommandCodeInitResult => ({
    success: ctx.errors.length === 0,
    dryRun,
    userLevel,
    filesCreated: ctx.created,
    filesSkipped: ctx.skipped,
    errors: ctx.errors,
    mcp,
    hooksFile: layout.settings,
    mcpFile: layout.mcp,
    rulesFile: layout.rules,
  });

  const shimSource = path.join(templatesRoot, '..', 'antigravity', 'ruflo-hook.cjs');
  if (!fs.existsSync(path.join(templatesRoot, 'docs', 'README.md')) || !fs.existsSync(shimSource)) {
    ctx.errors.push(
      `Command Code templates not found at ${templatesRoot}. Reinstall @claude-flow/cli or run from a monorepo checkout that includes templates/commandcode.`,
    );
    return done();
  }

  // Preflight: read and merge everything in memory first, so a malformed
  // settings.json / .mcp.json fails the run before a single file is written.
  let settingsText: string;
  let mcpText: string;
  let rulesText: string;
  let memoryText: string;
  try {
    const existingSettings = fs.existsSync(layout.settings) ? fs.readFileSync(layout.settings, 'utf-8') : null;
    const existingMcp = fs.existsSync(layout.mcp) ? fs.readFileSync(layout.mcp, 'utf-8') : null;
    const hookSet = commandCodeHookSet(userLevel ? layout.shim : undefined);
    settingsText = mergeCommandCodeSettings(existingSettings, hookSet, label(layout.settings));
    mcpText = mergeCommandCodeMcp(existingMcp, mcp, label(layout.mcp));

    const rulesTemplate = fs.readFileSync(path.join(templatesRoot, 'rules', 'ruflo-commandcode.md'), 'utf-8');
    const teamBusCmd = userLevel
      ? `node "${path.join(layout.scriptsDir, 'grok-team-bus.mjs')}"`
      : 'node scripts/grok-team-bus.mjs';
    rulesText = materializeCommandCodeRules(rulesTemplate, mcp, teamBusCmd);

    const existingMemory = fs.existsSync(memoryFile) ? fs.readFileSync(memoryFile, 'utf-8') : null;
    memoryText = mergeCommandCodeMemory(existingMemory, importLine);
  } catch (err) {
    ctx.errors.push(err instanceof Error ? err.message : String(err));
    return done();
  }

  try {
    // Shim: Ruflo's own file, always refreshed so it stays in step with the hooks.
    copyFileText(ctx, shimSource, layout.shim, true);

    writeText(ctx, layout.settings, settingsText, true);
    writeText(ctx, layout.mcp, mcpText, true);

    // Agents (kept unless --force)
    const agentsSource = path.join(templatesRoot, 'agents');
    for (const ent of fs.readdirSync(agentsSource, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isFile()) continue;
      copyFileText(ctx, path.join(agentsSource, ent.name), path.join(layout.agentsDir, ent.name), force);
    }

    // Skills: core skills from the package .claude/skills + template team skill.
    if (skills) {
      const packageSkills = options.skillsSourceDir ?? path.join(templatesRoot, '..', '..', '.claude', 'skills');
      for (const name of COMMANDCODE_SKILLS) {
        const from = name === 'agent-teams-commandcode'
          ? path.join(templatesRoot, 'skills', name)
          : path.join(packageSkills, name);
        if (!fs.existsSync(path.join(from, 'SKILL.md'))) continue;
        copyDir(ctx, from, path.join(layout.skillsDir, name));
      }
    }

    // Doctrine + memory import
    writeText(ctx, layout.rules, rulesText, force);
    writeText(ctx, memoryFile, memoryText, true);

    // Team bus CLI fallback (host-agnostic, same store as the MCP team_* tools)
    const busSource = path.join(templatesRoot, '..', 'grok', 'scripts');
    for (const name of ['grok-team-bus.mjs', 'grok-team-store.mjs']) {
      const src = path.join(busSource, name);
      if (!fs.existsSync(src)) continue;
      copyFileText(ctx, src, path.join(layout.scriptsDir, name), force);
    }

    if (docs) {
      copyFileText(ctx, path.join(templatesRoot, 'docs', 'README.md'), layout.docsFile, force);
    }
  } catch (err) {
    ctx.errors.push(err instanceof Error ? err.message : String(err));
  }

  return done();
}
