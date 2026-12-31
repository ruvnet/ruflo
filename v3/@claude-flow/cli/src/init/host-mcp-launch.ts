/**
 * Shared Ruflo MCP launch description for host init generators
 * (Grok, Command Code, …).
 *
 * Kept free of host-specific dependencies (no TOML parser) so every host
 * generator — and the team bus — can import it without pulling extra modules.
 */

import * as fs from 'node:fs';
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
  const npxArgs = ['-y', `ruflo@${version}`, 'mcp', 'start'];
  return process.platform === 'win32'
    ? { command: 'cmd', args: ['/c', 'npx', ...npxArgs], source: 'published', version }
    : { command: 'npx', args: npxArgs, source: 'published', version };
}
