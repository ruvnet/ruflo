/**
 * cleanup (#5270): ruflo's entries in shared config files, and a read-only
 * report of what ruflo left outside the project.
 *
 * Shared files (`.mcp.json`, `.claude/settings.json`) are never deleted by
 * hash. Only the entries ruflo itself adds are taken out; a file is deleted
 * only when nothing else is left in it AND the install manifest says init
 * created it. Global state (`~/.claude`, caches) is listed with the command to
 * remove it, and never touched.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GLOBAL_BLOCK_HEADING, globalClaudeMdCandidates } from '../init/global-claude-md.js';
import { isRufloHelperCommand } from '../init/helper-commands.js';
import { LEGACY_RUFLO_NPX_ALLOW_RULES, RUFLO_NPX_ALLOW_RULES, TERMINAL_EXECUTE_TOOL } from '../init/settings-generator.js';
import type { InstallManifest } from '../init/install-manifest.js';
import { output } from '../output.js';

/** Server keys init has used for ruflo's own MCP server (#2206, #2369, #2612). */
// Legacy dist-tag keys older inits wrote (same list writeMCPConfig treats as stale).
const LEGACY_MCP_KEYS = ['claude-flow@alpha', 'claude-flow@v3alpha'];
const RUFLO_MCP_KEYS = ['claude-flow', 'ruflo', ...LEGACY_MCP_KEYS];
/** Other servers some init presets add; they run third-party packages, so they are only reported. */
const PRESET_MCP_KEYS = ['ruv-swarm', 'flow-nexus'];
const RUFLO_PACKAGE_TOKEN = /^(?:ruflo|claude-flow|@claude-flow\/cli)(?:@\S*)?$/;

function readJsonFile(file: string): Record<string, unknown> | null {
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** A server entry that runs ruflo / claude-flow (matched on args, not `command`: on Windows that is `cmd`). */
function runsRuflo(server: unknown): boolean {
  const s = server as { command?: unknown; args?: unknown } | null;
  if (!s || typeof s !== 'object') return false;
  const tokens: string[] = [];
  if (typeof s.command === 'string') tokens.push(...s.command.split(/\s+/));
  if (Array.isArray(s.args)) for (const a of s.args) if (typeof a === 'string') tokens.push(...a.split(/\s+/));
  return tokens.some((t) => RUFLO_PACKAGE_TOKEN.test(t));
}

export interface McpPlan {
  file: string;
  removeServers: string[];
  reportServers: string[];
  /** Nothing would be left and init created the file. */
  deleteFile: boolean;
  /** The parsed file with ruflo's servers taken out. */
  next: Record<string, unknown>;
}

export function planMcpCleanup(root: string, manifest: InstallManifest | null): McpPlan | null {
  const file = path.join(root, '.mcp.json');
  const raw = readJsonFile(file);
  const servers = raw?.mcpServers;
  if (!raw || !servers || typeof servers !== 'object' || Array.isArray(servers)) return null;

  const kept: Record<string, unknown> = {};
  const removeServers: string[] = [];
  const reportServers: string[] = [];
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    if (RUFLO_MCP_KEYS.includes(name) && runsRuflo(entry)) removeServers.push(name);
    else {
      kept[name] = entry;
      if (PRESET_MCP_KEYS.includes(name)) reportServers.push(name);
    }
  }
  if (removeServers.length === 0 && reportServers.length === 0) return null;

  const next = { ...raw, mcpServers: kept };
  const empty = Object.keys(kept).length === 0 && Object.keys(raw).every((k) => k === 'mcpServers');
  const created = manifest?.createdConfigFiles?.includes('.mcp.json') ?? false;
  return { file, removeServers, reportServers, deleteFile: removeServers.length > 0 && empty && created, next };
}

export function applyMcpCleanup(plan: McpPlan): void {
  if (plan.removeServers.length === 0) return;
  if (plan.deleteFile) fs.rmSync(plan.file, { force: true });
  else fs.writeFileSync(plan.file, JSON.stringify(plan.next, null, 2) + '\n', 'utf-8');
}

const RUFLO_ALLOW_RULES = [...RUFLO_NPX_ALLOW_RULES, ...LEGACY_RUFLO_NPX_ALLOW_RULES, 'mcp__claude-flow__*'];
const RUFLO_ASK_RULES = [TERMINAL_EXECUTE_TOOL];
const RUFLO_DENY_RULES = ['Read(./.env)', 'Read(./.env.*)'];
const RUFLO_ENV = { CLAUDE_FLOW_V3_ENABLED: 'true', CLAUDE_FLOW_HOOKS_ENABLED: 'true' } as Record<string, string>;
const RUFLO_ATTRIBUTION = {
  commit: 'Co-Authored-By: ruflo-bot <ruflo-bot@users.noreply.github.com>',
  pr: '🤖 Generated with [RuFlo](https://github.com/ruvnet/ruflo)',
};
const HELPERS_PATH = /(?:^|[\s"'/\\])\.claude[\\/]helpers[\\/]/;

export interface SettingsExtrasResult {
  removed: string[];
  /** ruflo adds these too, but a user could have written them: left in place. */
  reported: string[];
}

/**
 * Take out the settings entries init adds that are unambiguously ruflo's
 * (exact values), beyond the hooks and `claudeFlow` block cleanup already
 * handles. Mutates `settings`.
 *
 * The `.env` deny rules and `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` are only
 * reported when init merged into a settings.json that was already there (the
 * user may have written them). When the manifest says init created the file
 * (`createdByInit`), every exact generated value is init's and goes too.
 */
export function pruneSettingsExtras(settings: Record<string, any>, createdByInit = false): SettingsExtrasResult {
  const removed: string[] = [];
  const reported: string[] = [];

  const perms = settings.permissions;
  if (perms && typeof perms === 'object' && !Array.isArray(perms)) {
    if (Array.isArray(perms.allow)) {
      const rest = perms.allow.filter((r: unknown) => !(typeof r === 'string' && RUFLO_ALLOW_RULES.includes(r)));
      for (const r of perms.allow) if (typeof r === 'string' && RUFLO_ALLOW_RULES.includes(r)) removed.push(`permissions.allow ${r}`);
      if (rest.length > 0) perms.allow = rest; else delete perms.allow;
    }
    if (Array.isArray(perms.ask)) {
      // Without ruflo's allow rule, the terminal_execute ask rule guards nothing of the user's.
      const rest = perms.ask.filter((r: unknown) => !(typeof r === 'string' && RUFLO_ASK_RULES.includes(r)));
      for (const r of perms.ask) if (typeof r === 'string' && RUFLO_ASK_RULES.includes(r)) removed.push(`permissions.ask ${r}`);
      if (rest.length > 0) perms.ask = rest; else delete perms.ask;
    }
    if (Array.isArray(perms.deny)) {
      const ours = (r: unknown) => typeof r === 'string' && RUFLO_DENY_RULES.includes(r);
      for (const r of perms.deny.filter(ours)) {
        if (createdByInit) removed.push(`permissions.deny ${r}`);
        else reported.push(`permissions.deny ${r} (protects .env; remove by hand if unwanted)`);
      }
      if (createdByInit) {
        const rest = perms.deny.filter((r: unknown) => !ours(r));
        if (rest.length > 0) perms.deny = rest; else delete perms.deny;
      }
    }
    if (Object.keys(perms).length === 0) delete settings.permissions;
  }

  const env = settings.env;
  if (env && typeof env === 'object' && !Array.isArray(env)) {
    for (const [key, value] of Object.entries(RUFLO_ENV)) {
      if (env[key] === value) { delete env[key]; removed.push(`env.${key}`); }
    }
    if (createdByInit && env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS === '1') {
      delete env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS;
      removed.push('env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS');
    } else if ('CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS' in env) {
      reported.push('env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS (a Claude Code flag you may use yourself)');
    }
    if (Object.keys(env).length === 0) delete settings.env;
  }

  // .claude/helpers is removed by cleanup, so a status line that runs a helper there would break.
  const statusCommand = settings.statusLine?.command;
  if (typeof statusCommand === 'string' && (isRufloHelperCommand(statusCommand) || HELPERS_PATH.test(statusCommand))) {
    delete settings.statusLine;
    removed.push('statusLine');
  }

  const attribution = settings.attribution;
  if (attribution && attribution.commit === RUFLO_ATTRIBUTION.commit && attribution.pr === RUFLO_ATTRIBUTION.pr
    && Object.keys(attribution).length === 2) {
    delete settings.attribution;
    removed.push('attribution');
  }
  return { removed, reported };
}

export interface GlobalFinding {
  what: string;
  where: string;
  remove: string;
}

function rmCommand(target: string): string {
  return process.platform === 'win32' ? `Remove-Item -Recurse -Force "${target}"` : `rm -rf "${target}"`;
}

function mentionsRuflo(text: string): boolean {
  return /ruflo|claude-flow/i.test(text);
}

function pluginFindings(claudeDir: string): GlobalFinding[] {
  const out: GlobalFinding[] = [];
  const pluginsDir = path.join(claudeDir, 'plugins');
  const installed = readJsonFile(path.join(pluginsDir, 'installed_plugins.json'));
  const plugins = installed?.plugins;
  if (plugins && typeof plugins === 'object') {
    for (const [name, installs] of Object.entries(plugins as Record<string, unknown>)) {
      if (!mentionsRuflo(name)) continue;
      const scopes = Array.isArray(installs) ? installs as Array<{ scope?: unknown; projectPath?: unknown } | null> : [];
      const detail = scopes.map((i) => {
        const scope = typeof i?.scope === 'string' ? i.scope : '?';
        const project = typeof i?.projectPath === 'string' ? i.projectPath : null;
        return project ? `${scope}: ${project}${fs.existsSync(project) ? '' : ' (project gone)'}` : scope;
      }).join(', ');
      out.push({ what: `Claude Code plugin ${name}${detail ? ` [${detail}]` : ''}`, where: path.join(pluginsDir, 'installed_plugins.json'), remove: `claude plugin uninstall ${name}` });
    }
  }
  const markets = readJsonFile(path.join(pluginsDir, 'known_marketplaces.json'));
  for (const name of Object.keys(markets ?? {})) {
    if (mentionsRuflo(name)) out.push({ what: `plugin marketplace ${name}`, where: path.join(pluginsDir, 'known_marketplaces.json'), remove: `claude plugin marketplace remove ${name}` });
  }
  return out;
}

function npxCacheDirs(home: string): string[] {
  const cacheRoot = process.env.npm_config_cache
    || (process.platform === 'win32' && process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'npm-cache') : path.join(home, '.npm'));
  const npx = path.join(cacheRoot, '_npx');
  const out: string[] = [];
  let entries: string[] = [];
  try { entries = fs.readdirSync(npx); } catch { return out; }
  for (const entry of entries) {
    const nm = path.join(npx, entry, 'node_modules');
    if (['ruflo', 'claude-flow', '@claude-flow'].some((p) => fs.existsSync(path.join(nm, p)))) out.push(path.join(npx, entry));
  }
  return out;
}

/** What ruflo left outside the project. Reads only; never deletes. */
export function collectGlobalFindings(home = os.homedir()): GlobalFinding[] {
  const out: GlobalFinding[] = [];
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  out.push(...pluginFindings(claudeDir));

  // `init --global` writes $CLAUDE_CONFIG_DIR/CLAUDE.md (else ~/.claude); older
  // inits wrote ~/.claude/CLAUDE.md even when $CLAUDE_CONFIG_DIR was set.
  for (const globalMd of globalClaudeMdCandidates(home)) {
    try {
      if (fs.readFileSync(globalMd, 'utf-8').includes(GLOBAL_BLOCK_HEADING)) {
        out.push({ what: 'the "Ruflo Integration" block init --global adds', where: globalMd, remove: `delete the "${GLOBAL_BLOCK_HEADING}" heading and the lines under it by hand` });
      }
    } catch { /* absent */ }
  }

  const claudeJson = readJsonFile(path.join(home, '.claude.json'));
  const userServers = claudeJson?.mcpServers as Record<string, unknown> | undefined;
  for (const key of RUFLO_MCP_KEYS) {
    if (userServers && typeof userServers === 'object' && key in userServers) {
      out.push({ what: `user-scope MCP server "${key}"`, where: path.join(home, '.claude.json'), remove: `claude mcp remove ${key} -s user` });
    }
  }
  const projects = claudeJson?.projects as Record<string, { mcpServers?: Record<string, unknown> }> | undefined;
  for (const [project, entry] of Object.entries(projects && typeof projects === 'object' ? projects : {})) {
    const servers = entry?.mcpServers;
    for (const key of RUFLO_MCP_KEYS) {
      if (servers && typeof servers === 'object' && key in servers) {
        out.push({ what: `local-scope MCP server "${key}" for ${project}`, where: path.join(home, '.claude.json'), remove: `cd "${project}" && claude mcp remove ${key} -s local` });
      }
    }
  }

  for (const dir of [
    path.join(home, '.cache', 'ruflo'), path.join(home, '.config', 'ruflo'),
    path.join(home, '.config', 'claude-flow'), path.join(home, '.claude-flow'),
    // consent receipts, first-run markers, package caches
    path.join(home, '.ruflo'),
  ]) {
    if (fs.existsSync(dir)) out.push({ what: 'ruflo data directory', where: dir, remove: rmCommand(dir) });
  }
  for (const dir of npxCacheDirs(home)) {
    out.push({ what: 'npx cache entry holding ruflo / @claude-flow', where: dir, remove: rmCommand(dir) });
  }
  return out;
}

export function printGlobalFindings(findings: GlobalFinding[]): void {
  output.writeln(output.bold('Outside this project (not touched; remove by hand if you want them gone):'));
  if (findings.length === 0) {
    output.writeln(output.dim('  nothing found'));
    return;
  }
  for (const f of findings) {
    output.writeln(`  - ${f.what}`);
    output.writeln(output.dim(`      ${f.where}`));
    output.writeln(output.dim(`      ${f.remove}`));
  }
}
