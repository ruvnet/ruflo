#!/usr/bin/env node
/**
 * Regression guard for issue #5530.
 *
 * `ruv-swarm` does not ship `github`, `actions`, `swarm`, or `swarm-status`
 * CLI subcommands (each prints generic help and exits 0). Bundled init
 * templates and mirrored repo template trees must never emit those
 * unsupported invocations.
 *
 * Usage:
 *   node scripts/audit-no-unsupported-ruv-swarm.mjs         # exit 1 on any match
 *   node scripts/audit-no-unsupported-ruv-swarm.mjs --json  # machine-readable report
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const TEMPLATE_ROOTS = [
  'v3/@claude-flow/cli/.claude',
  '.claude',
  '.agents/skills',
  'v3/@claude-flow/mcp/.claude',
];

export const UNSUPPORTED_RUV_SWARM_RE =
  /ruv-swarm(@[^ ]+)? (github|actions|swarm|swarm-status)( |$)/;

function toPosix(p) {
  return p.split(sep).join('/');
}

function walkFiles(dir, out) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export function scanDirForUnsupportedRuvSwarm(dir, baseDir = dir) {
  const hits = [];
  let filesScanned = 0;
  for (const file of walkFiles(dir, [])) {
    filesScanned += 1;
    const lines = readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(UNSUPPORTED_RUV_SWARM_RE);
      if (m) {
        hits.push({
          file: toPosix(relative(baseDir, file)),
          line: i + 1,
          match: m[0].trim(),
          text: lines[i].trim(),
        });
      }
    }
  }
  return { filesScanned, hits };
}

export function scanUnsupportedRuvSwarm(repoRoot = DEFAULT_REPO_ROOT) {
  const hits = [];
  let filesScanned = 0;
  for (const relRoot of TEMPLATE_ROOTS) {
    const absRoot = join(repoRoot, relRoot);
    const res = scanDirForUnsupportedRuvSwarm(absRoot, repoRoot);
    filesScanned += res.filesScanned;
    hits.push(...res.hits);
  }
  return { filesScanned, hits };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const asJson = process.argv.includes('--json');
  const report = scanUnsupportedRuvSwarm();
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.hits.length > 0) {
    console.error(
      `#5530 regression: found ${report.hits.length} unsupported ruv-swarm command(s) across ${report.filesScanned} template files:`,
    );
    for (const h of report.hits.slice(0, 30)) {
      console.error(`  ${h.file}:${h.line}: ${h.text}`);
    }
    if (report.hits.length > 30) {
      console.error(`  ... and ${report.hits.length - 30} more`);
    }
  } else {
    console.log(
      `OK — 0 unsupported ruv-swarm commands across ${report.filesScanned} template files.`,
    );
  }
  process.exit(report.hits.length > 0 ? 1 : 0);
}
