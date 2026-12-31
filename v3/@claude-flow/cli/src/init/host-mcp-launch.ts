/**
 * Shared Ruflo MCP launch description for host init generators
 * (Grok, Command Code, …).
 *
 * Kept free of host-specific dependencies (no TOML parser) so every host
 * generator — and the team bus — can import it without pulling extra modules.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface McpLaunch {
  command: string;
  args: string[];
  /** published: pinned to this CLI's npm version; checkout: this local build */
  source: 'published' | 'checkout';
  version: string;
}

/** Root of the installed @claude-flow/cli package (holds package.json and templates/). */
export function cliPackageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../..'), // dist/src/init → package root
    path.resolve(here, '../..'), // src/init → package root
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'package.json')) && fs.existsSync(path.join(c, 'templates'))) {
      return c;
    }
  }
  return candidates[0];
}

function packageVersion(root: string): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Android/Termux cannot install the published npm graph through npx:
 * @claude-flow/memory rejects `os: android` (EBADPLATFORM), and npm bin shims
 * with a `#!/usr/bin/env node` shebang fail when termux-exec is not active.
 * A globally installed `ruflo` (or @claude-flow/cli) can still be started as
 * `node <entry> mcp start`. Only accept a stable install — never the ephemeral
 * npx cache (`_npx`), which is not guaranteed to survive.
 */
function androidInstalledEntry(root: string): string | null {
  const candidates: string[] = [];
  if (!root.split(path.sep).includes('_npx')) {
    candidates.push(path.join(root, 'bin', 'cli.js'), path.join(root, 'bin', 'ruflo.js'));
  }
  const prefix = path.resolve(path.dirname(process.execPath), '..');
  for (const base of [prefix, path.join(os.homedir(), '.local')]) {
    candidates.push(
      path.join(base, 'lib', 'node_modules', 'ruflo', 'bin', 'ruflo.js'),
      path.join(base, 'lib', 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js'),
    );
  }
  for (const file of candidates) {
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/** Version of the package that owns `entry` (…/<pkg>/bin/<script>), or fallback. */
function entryVersion(entry: string, fallback: string): string {
  const v = packageVersion(path.dirname(path.dirname(entry)));
  return v !== '0.0.0' ? v : fallback;
}

/**
 * How a host starts the Ruflo MCP server.
 *
 * The team_* tools ship in the same release as the host init, so the server is
 * pinned to the version that is running this init — never `@latest`, which can
 * be an older release without them. Running from a source checkout (not under
 * node_modules) points at that checkout's CLI, since its version may not be
 * published yet.
 */
export function rufloMcpLaunch(root: string = cliPackageRoot()): McpLaunch {
  const version = packageVersion(root);
  const published = root.split(path.sep).includes('node_modules');
  if (!published) {
    return {
      command: 'node',
      args: [path.join(root, 'bin', 'cli.js'), 'mcp', 'start'],
      source: 'checkout',
      version,
    };
  }
  if (process.platform === 'android') {
    const entry = androidInstalledEntry(root);
    if (entry) {
      return {
        command: process.execPath,
        args: [entry, 'mcp', 'start'],
        source: 'published',
        version: entryVersion(entry, version),
      };
    }
  }
  const npxArgs = ['-y', `ruflo@${version}`, 'mcp', 'start'];
  return process.platform === 'win32'
    ? { command: 'cmd', args: ['/c', 'npx', ...npxArgs], source: 'published', version }
    : { command: 'npx', args: npxArgs, source: 'published', version };
}
