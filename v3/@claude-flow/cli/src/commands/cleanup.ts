/**
 * V3 CLI Cleanup Command
 * Removes project artifacts created by claude-flow/ruflo
 *
 * Created with ruv.io
 */

import type { Command, CommandContext, CommandResult } from '../types.js';
import { output } from '../output.js';
import { existsSync, statSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { readInstallManifest, type InstallManifest } from '../init/install-manifest.js';
import { planProjectFiles, removeProjectFiles, type ProjectFilePlan } from './cleanup-manifest.js';
import { applyMcpCleanup, collectGlobalFindings, planMcpCleanup, printGlobalFindings, pruneSettingsExtras, type GlobalFinding, type McpPlan } from './cleanup-config.js';

/**
 * Ruflo-owned subdirectories within .claude/ that are safe to delete.
 * Everything else in .claude/ (agents, skills, commands, settings.local.json,
 * memory.db, worktrees, launch.json) belongs to Claude Code and must be preserved.
 * See: https://github.com/ruvnet/ruflo/issues/1557
 */
const CLAUDE_OWNED_SUBDIRS = [
  { path: join('.claude', 'helpers'), description: 'Ruflo hook scripts' },
];

/**
 * Artifact directories and files that claude-flow/ruflo may create
 */
const ARTIFACT_DIRS = [
  { path: '.claude-flow', description: 'Capabilities and configuration' },
  { path: '.swarm', description: 'Swarm state' },
  { path: '.hive-mind', description: 'Consensus state' },
  { path: 'coordination', description: 'Coordination data' },
];

/**
 * Directories a project may own just as well as ruflo. Each one is removed only
 * when it holds a path ruflo itself writes, so `cleanup --force` cannot take a
 * project's own `data/` or `memory/` folder with it (issue #4833):
 *   - `data/memory` is the default `CLAUDE_FLOW_MEMORY_PATH` store directory.
 *   - `memory/memory.db` is the v2 memory database.
 */
const SHARED_ARTIFACT_DIRS = [
  { path: 'data', description: 'Memory databases', markers: [join('data', 'memory')] },
  { path: 'memory', description: 'Memory storage', markers: [join('memory', 'memory.db'), join('memory', 'store.json')] },
];

const ARTIFACT_FILES = [
  { path: 'claude-flow.config.json', description: 'Claude Flow configuration' },
];

/**
 * Paths to preserve when --keep-config is set
 */
const KEEP_CONFIG_PATHS = [
  'claude-flow.config.json',
  join('.claude', 'settings.json'),
];

/**
 * What makes a hook entry ruflo's: its command runs one of the helpers ruflo
 * deploys into `.claude/helpers/`, or names the CLI itself. Every other entry in
 * `.claude/settings.json` belongs to the user and must survive (issue #4833).
 */
const RUFLO_HOOK_COMMAND = /(?:^|[\s"'/\\])\.claude[\\/]helpers[\\/]|(?:^|[\s"'/\\])claude-flow(?:@|[\s"'/\\]|$)|(?:^|[\s"'/\\])ruflo(?:@|[\s"'/\\]|$)/i;

type HookEntry = { command?: unknown };
type HookMatcher = { hooks?: unknown };

function isRufloHook(hook: unknown): boolean {
  const command = (hook as HookEntry | null)?.command;
  return typeof command === 'string' && RUFLO_HOOK_COMMAND.test(command);
}

/**
 * Drop ruflo's hook matchers from a settings `hooks` block and keep everything the
 * user wrote. A matcher that mixes both keeps its user half. Returns undefined when
 * no hook is left, so the caller can drop the key entirely.
 */
function pruneRufloHooks(hooks: unknown): Record<string, unknown> | undefined {
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return undefined;
  const kept: Record<string, unknown> = {};

  for (const [event, matchers] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(matchers)) {
      kept[event] = matchers;
      continue;
    }
    const survivors: unknown[] = [];
    for (const matcher of matchers as HookMatcher[]) {
      const inner = matcher?.hooks;
      if (!Array.isArray(inner)) {
        survivors.push(matcher);
        continue;
      }
      const rest = inner.filter((hook) => !isRufloHook(hook));
      if (rest.length === inner.length) survivors.push(matcher);
      else if (rest.length > 0) survivors.push({ ...matcher, hooks: rest });
    }
    if (survivors.length > 0) kept[event] = survivors;
  }

  return Object.keys(kept).length > 0 ? kept : undefined;
}

interface SettingsCleanup {
  next: Record<string, unknown>;
  removed: string[];
  reported: string[];
  /** Nothing is left and the install manifest says init created the file. */
  deleteFile: boolean;
}

/**
 * Plan the surgical clean of .claude/settings.json: ruflo's hooks, the
 * claudeFlow block, and the exact entries init adds (#5270). Returns null when
 * the file is not readable JSON (it is then left alone, as before).
 */
function planSettingsCleanup(settingsPath: string, manifest: InstallManifest | null): SettingsCleanup | null {
  let raw: Record<string, any>;
  try {
    raw = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  } catch {
    return null;
  }
  const removed: string[] = [];
  // Only ruflo's own hook entries go; the user's hooks stay (#4833).
  const hooks = pruneRufloHooks(raw.hooks);
  if (JSON.stringify(hooks) !== JSON.stringify(raw.hooks)) removed.push('ruflo hooks');
  if (hooks === undefined) delete raw.hooks;
  else raw.hooks = hooks;
  if ('claudeFlow' in raw) removed.push('claudeFlow');
  delete raw.claudeFlow;
  const created = manifest?.createdConfigFiles?.includes('.claude/settings.json') ?? false;
  const extras = pruneSettingsExtras(raw, created);
  removed.push(...extras.removed);
  return { next: raw, removed, reported: extras.reported, deleteFile: created && Object.keys(raw).length === 0 };
}

function printProjectFilePlan(plan: ProjectFilePlan, manifest: InstallManifest | null, dryRun: boolean, pruneTemplates: boolean): void {
  const verb = dryRun ? '[would remove]' : '[remove]';
  output.writeln(output.bold(manifest
    ? `Files init installed (install manifest, ruflo ${manifest.cliVersion}):`
    : 'Agents, skills and commands (no install manifest):'));
  for (const p of plan.remove) output.writeln(output.warning(`  ${verb} ${p}  - unmodified since init`));
  for (const p of plan.templateIdentical) output.writeln(output.warning(`  ${verb} ${p}  - identical to this version's template`));
  for (const p of plan.modified) output.writeln(output.dim(`  [keep] ${p}  - modified, kept`));
  for (const r of plan.rejected) output.writeln(output.dim(`  [refused] ${r.path}  - ${r.reason}`));
  for (const p of plan.kept) output.writeln(output.dim(`  [keep] ${p}  - not installed by ruflo, or changed`));
  if (plan.missing.length > 0) output.writeln(output.dim(`  ${plan.missing.length} recorded file(s) are already gone`));
  if (pruneTemplates && !plan.templatesChecked) {
    output.writeln(output.dim(`  --prune-templates: nothing was compared: ${plan.templatesSkippedReason ?? 'no template directory'}`));
  } else if (!pruneTemplates && plan.kept.length > 0) {
    output.writeln(output.dim('  Files not in an install manifest are kept. --prune-templates also removes the ones'));
    output.writeln(output.dim('  byte-identical to the templates this version ships.'));
  }
  output.writeln();
}

function printMcpPlan(plan: McpPlan, dryRun: boolean): void {
  const verb = dryRun ? '[would remove]' : '[removed]';
  for (const name of plan.removeServers) output.writeln(output.warning(`  ${verb} .mcp.json server "${name}"`));
  if (plan.removeServers.length > 0 && plan.deleteFile) output.writeln(output.warning(`  ${verb} file .mcp.json  - init created it and nothing else is left`));
  for (const name of plan.reportServers) {
    output.writeln(output.dim(`  [keep] .mcp.json server "${name}"  - an init preset adds it; remove it by hand if unused`));
  }
}

/**
 * Calculate the total size of a path (file or directory) in bytes
 */
function getSize(fullPath: string): number {
  try {
    const stat = statSync(fullPath);
    if (stat.isFile()) {
      return stat.size;
    }
    if (stat.isDirectory()) {
      let total = 0;
      const entries = readdirSync(fullPath, { withFileTypes: true });
      for (const entry of entries) {
        total += getSize(join(fullPath, entry.name));
      }
      return total;
    }
  } catch {
    // Permission errors, broken symlinks, etc.
  }
  return 0;
}

/**
 * Format bytes into a human-readable string
 */
function formatSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/**
 * Cleanup command definition
 */
export const cleanupCommand: Command = {
  name: 'cleanup',
  // Dry run by default. Removes only files init recorded (install manifest) that are still
  // unmodified, strips ruflo's entries from .mcp.json and settings.json, and lists what ruflo
  // left outside the project without touching it (#5270).
  description: 'Remove ruflo project artifacts (dry run by default); keeps files you changed or added',
  aliases: ['clean'],
  options: [
    {
      name: 'dry-run',
      short: 'n',
      description: 'Show what would be removed without deleting (default behavior)',
      type: 'boolean',
      default: true,
    },
    {
      name: 'force',
      short: 'f',
      description: 'Actually delete the artifacts',
      type: 'boolean',
      default: false,
    },
    {
      name: 'keep-config',
      short: 'k',
      description: 'Preserve claude-flow.config.json, .claude/settings.json and .mcp.json',
      type: 'boolean',
      default: false,
    },
    {
      name: 'prune-templates',
      description: 'Also remove agent/skill/command files missing from the install manifest that are byte-identical to this version\'s templates (older installs)',
      type: 'boolean',
      default: false,
    },
  ],
  examples: [
    {
      command: 'cleanup',
      description: 'Show what would be removed (dry run)',
    },
    {
      command: 'cleanup --force',
      description: 'Remove all claude-flow artifacts',
    },
    {
      command: 'cleanup --force --keep-config',
      description: 'Remove artifacts but keep configuration files',
    },
    {
      command: 'cleanup --prune-templates',
      description: 'Show which unrecorded agents/skills/commands match the shipped templates (dry run)',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const force = ctx.flags.force === true;
    const keepConfig = ctx.flags.keepConfig === true || ctx.flags['keep-config'] === true;
    const pruneTemplates = ctx.flags.pruneTemplates === true || ctx.flags['prune-templates'] === true;
    const cwd = ctx.cwd;

    const dryRun = !force;

    // #5270: read the install manifest before .claude-flow (which holds it) is removed.
    const manifest = readInstallManifest(cwd);
    const filePlan = planProjectFiles(cwd, manifest, { pruneTemplates });
    const mcpPlan = keepConfig ? null : planMcpCleanup(cwd, manifest);
    const settingsPlan = existsSync(join(cwd, '.claude', 'settings.json'))
      ? planSettingsCleanup(join(cwd, '.claude', 'settings.json'), manifest)
      : null;
    // Read-only and best-effort: an odd file under ~/.claude must never stop the project cleanup.
    let globalFindings: GlobalFinding[];
    try {
      globalFindings = collectGlobalFindings();
    } catch (err) {
      globalFindings = [{ what: 'could not read ruflo state outside the project', where: err instanceof Error ? err.message : String(err), remove: 'check ~/.claude and the npm cache by hand' }];
    }
    const projectFiles = [...filePlan.remove, ...filePlan.templateIdentical];
    const hasFileReport = projectFiles.length > 0 || filePlan.modified.length > 0
      || filePlan.rejected.length > 0 || (manifest !== null && filePlan.kept.length > 0) || (pruneTemplates && filePlan.kept.length > 0);

    output.writeln();
    output.writeln(output.bold(dryRun
      ? 'Claude Flow Cleanup (dry run)'
      : 'Claude Flow Cleanup'));
    output.writeln();

    const found: { path: string; description: string; size: number; type: 'dir' | 'file'; skipped?: boolean }[] = [];
    let totalSize = 0;

    // Scan ruflo-owned subdirs within .claude/ (surgical — preserves Claude Code files)
    for (const artifact of CLAUDE_OWNED_SUBDIRS) {
      const fullPath = join(cwd, artifact.path);
      if (existsSync(fullPath)) {
        const size = getSize(fullPath);
        found.push({ path: artifact.path, description: artifact.description, size, type: 'dir' });
        totalSize += size;
      }
    }

    // Check if .claude/settings.json has ruflo hooks/claudeFlow blocks to clean
    const settingsPath = join(cwd, '.claude', 'settings.json');
    if (existsSync(settingsPath)) {
      const description = !settingsPlan
        ? 'Remove ruflo hooks/claudeFlow blocks (preserves rest)'
        : settingsPlan.deleteFile
          ? 'Delete: init created it and only ruflo entries are in it'
          : `Remove ruflo entries (${settingsPlan.removed.join(', ') || 'none found'}); preserves the rest`;
      found.push({ path: join('.claude', 'settings.json'), description, size: 0, type: 'file' });
    }

    // Scan standalone artifact directories
    for (const artifact of ARTIFACT_DIRS) {
      const fullPath = join(cwd, artifact.path);
      if (existsSync(fullPath)) {
        const size = getSize(fullPath);
        found.push({ path: artifact.path, description: artifact.description, size, type: 'dir' });
        totalSize += size;
      }
    }

    // Scan directories a project may own. A bare `data/` or `memory/` is not
    // enough: only the presence of ruflo's own file inside makes it an artifact.
    for (const artifact of SHARED_ARTIFACT_DIRS) {
      const fullPath = join(cwd, artifact.path);
      if (!existsSync(fullPath)) continue;
      const owned = artifact.markers.some((marker) => existsSync(join(cwd, marker)));
      if (!owned) {
        output.writeln(output.dim(`  [skip] dir   ${artifact.path}  - not created by ruflo`));
        continue;
      }
      const size = getSize(fullPath);
      found.push({ path: artifact.path, description: artifact.description, size, type: 'dir' });
      totalSize += size;
    }

    // Scan files
    for (const artifact of ARTIFACT_FILES) {
      const fullPath = join(cwd, artifact.path);
      if (existsSync(fullPath)) {
        const size = getSize(fullPath);
        found.push({ path: artifact.path, description: artifact.description, size, type: 'file' });
        totalSize += size;
      }
    }

    const projectData = { manifest: manifest !== null, plan: filePlan, mcp: mcpPlan, removedFiles: [] as string[], global: globalFindings };

    if (found.length === 0 && !hasFileReport && !mcpPlan) {
      output.writeln(output.info('No claude-flow artifacts found in the current directory.'));
      output.writeln();
      printGlobalFindings(globalFindings);
      output.writeln();
      return { success: true, message: 'Nothing to clean', data: { found, removedCount: 0, removedSize: 0, dryRun, project: projectData } };
    }

    // #5270: files init installed under .claude/ (and a CLAUDE.md it created),
    // removed only while unmodified. Done before .claude-flow goes, though the
    // manifest is already in memory.
    if (hasFileReport || filePlan.kept.length > 0) {
      printProjectFilePlan(filePlan, manifest, dryRun, pruneTemplates);
      if (!dryRun && projectFiles.length > 0) {
        const { removed, failed } = removeProjectFiles(cwd, projectFiles);
        projectData.removedFiles = removed;
        output.writeln(output.success(`  [removed] ${removed.length} file(s) init installed`));
        for (const f of failed) output.writeln(output.error(`  [failed] ${f.path}  - ${f.reason}`));
        output.writeln();
      }
    }

    if (mcpPlan) {
      printMcpPlan(mcpPlan, dryRun);
      if (!dryRun) {
        try {
          applyMcpCleanup(mcpPlan);
        } catch (err) {
          output.writeln(output.error(`  [failed] .mcp.json  - ${err instanceof Error ? err.message : String(err)}`));
        }
      }
      output.writeln();
    }

    // Mark items that would be skipped due to --keep-config
    if (keepConfig) {
      for (const item of found) {
        if (KEEP_CONFIG_PATHS.includes(item.path)) {
          item.skipped = true;
        }
      }
    }

    // Display what was found
    output.writeln(output.bold('Artifacts found:'));
    output.writeln();

    let removedCount = 0;
    let removedSize = 0;
    let skippedCount = 0;

    for (const item of found) {
      const sizeStr = formatSize(item.size);
      const typeLabel = item.type === 'dir' ? 'dir ' : 'file';

      if (item.skipped) {
        output.writeln(output.dim(`  [skip] ${typeLabel}  ${item.path}  (${sizeStr}) - ${item.description}`));
        skippedCount++;
        continue;
      }

      if (dryRun) {
        output.writeln(output.warning(`  [would remove] ${typeLabel}  ${item.path}  (${sizeStr}) - ${item.description}`));
      } else {
        // Actually delete
        try {
          const fullPath = join(cwd, item.path);
          // Special handling: surgically clean settings.json instead of deleting
          if (item.path === join('.claude', 'settings.json')) {
            // Only ruflo's own entries go; the user's stay (#4833, #5270).
            // Unparseable JSON: settingsPlan is null and the file is left alone.
            if (settingsPlan?.deleteFile) rmSync(fullPath, { force: true });
            else if (settingsPlan) writeFileSync(fullPath, JSON.stringify(settingsPlan.next, null, 2) + '\n', 'utf-8');
          } else if (item.type === 'dir') {
            rmSync(fullPath, { recursive: true, force: true });
          } else {
            rmSync(fullPath, { force: true });
          }
          output.writeln(output.success(`  [removed] ${typeLabel}  ${item.path}  (${sizeStr}) - ${item.description}`));
          removedCount++;
          removedSize += item.size;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          output.writeln(output.error(`  [failed] ${typeLabel}  ${item.path}  - ${msg}`));
        }
      }
    }

    // Summary
    output.writeln();
    output.writeln(output.bold('Summary:'));

    if (dryRun) {
      const actionable = found.filter(f => !f.skipped);
      output.writeln(`  Found ${actionable.length} artifact(s) totaling ${formatSize(totalSize)}`);
      if (skippedCount > 0) {
        output.writeln(`  ${skippedCount} item(s) would be preserved (--keep-config)`);
      }
    } else {
      output.writeln(`  Removed ${removedCount} artifact(s) totaling ${formatSize(removedSize)}`);
      if (skippedCount > 0) {
        output.writeln(`  Preserved ${skippedCount} item(s) (--keep-config)`);
      }
    }

    if (dryRun && projectFiles.length > 0) {
      output.writeln(`  ${projectFiles.length} file(s) init installed would be removed`);
    } else if (!dryRun && projectData.removedFiles.length > 0) {
      output.writeln(`  Removed ${projectData.removedFiles.length} file(s) init installed`);
    }
    if (filePlan.modified.length + filePlan.kept.length > 0) {
      output.writeln(`  Kept ${filePlan.modified.length + filePlan.kept.length} agent/skill/command file(s) that are yours or were changed`);
    }
    for (const note of settingsPlan && !keepConfig ? settingsPlan.reported : []) {
      output.writeln(output.dim(`  Left in .claude/settings.json: ${note}`));
    }
    if (dryRun) {
      output.writeln();
      output.writeln(output.dim('  This was a dry run. Use --force to actually remove artifacts.'));
    }

    output.writeln();
    printGlobalFindings(globalFindings);
    output.writeln();

    return {
      success: true,
      message: dryRun
        ? `Dry run: ${found.length} artifact(s) found`
        : `Removed ${removedCount} artifact(s)`,
      data: { found, removedCount, removedSize, dryRun, project: projectData },
    };
  },
};

export default cleanupCommand;
