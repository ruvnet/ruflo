/**
 * Auto-install utility for optional MCP tool dependencies
 *
 * When an MCP tool requires an optional package that isn't installed,
 * this utility attempts to install it automatically on first use.
 */

import { spawnSync } from 'child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cliDependencySpec } from '../init/pinning.js';
import { autoInstallDir, isolatedInstall } from '../runtime/npx-isolation.js';

// Track which packages we've attempted to install this session
const installAttempts = new Set<string>();

export interface AutoInstallOptions {
  /**
   * Timeout in milliseconds for npm install (default: 60000)
   */
  timeout?: number;

  /**
   * Silent install (no console output)
   */
  silent?: boolean;
}

/**
 * Auto-install a package if not available
 *
 * @param packageName - npm package name to install
 * @param options - Installation options
 * @returns true if installed successfully or already attempted
 */
export async function autoInstallPackage(
  packageName: string,
  options: AutoInstallOptions = {}
): Promise<boolean> {
  const { timeout = 60000, silent = false } = options;

  // Validate package name to prevent command injection (CVE fix)
  // Valid npm package names: @scope/name or name, alphanumeric with - . _ ~
  const validPackageName = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[a-z0-9-._~]+)?$/i;
  if (!validPackageName.test(packageName)) {
    if (!silent) {
      console.error(`[claude-flow] Invalid package name: ${packageName}`);
    }
    return false;
  }

  // Only attempt once per session
  if (installAttempts.has(packageName)) {
    return false;
  }
  installAttempts.add(packageName);

  try {
    if (!silent) {
      console.error(`[claude-flow] Auto-installing ${packageName}...`);
    }

    // Use spawn with array args to prevent shell injection
    // Into a ruflo-owned directory: an install in the opened project would run that
    // project's lifecycle scripts and take the package from its .npmrc registry.
    const npm = isolatedInstall(/.@/.test(packageName) ? packageName : cliDependencySpec(packageName));
    if (!npm) throw new Error('npm was not found');
    const result = spawnSync(npm.command, npm.args, {
      stdio: silent ? 'pipe' : ['pipe', 'pipe', 'pipe'],
      timeout,
      shell: false, // Explicitly disable shell
    });

    if (result.status !== 0) {
      throw new Error(result.stderr?.toString() || 'Installation failed');
    }

    if (!silent) {
      console.error(`[claude-flow] Successfully installed ${packageName}`);
    }
    return true;
  } catch (error) {
    if (!silent) {
      console.error(`[claude-flow] Failed to auto-install ${packageName}: ${error}`);
    }
    return false;
  }
}

/**
 * Import a package that autoInstallPackage() installed. It lives outside the
 * CLI's own module path, so the ESM entry is taken from its manifest.
 */
export async function importAutoInstalled<T = unknown>(packageName: string): Promise<T> {
  const root = join(autoInstallDir(), 'node_modules', packageName);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')) as {
    main?: string;
    exports?: { '.'?: { import?: string } };
  };
  const entry = pkg.exports?.['.']?.import ?? pkg.main ?? 'index.js';
  return await import(pathToFileURL(join(root, entry)).href) as T;
}

/**
 * Try to import a package, auto-install if not found, and retry
 *
 * @param packageName - npm package name
 * @param options - Installation options
 * @returns The imported module or null if failed
 */
export async function tryImportOrInstall<T = unknown>(
  packageName: string,
  options: AutoInstallOptions = {}
): Promise<T | null> {
  try {
    // First try to import
    return await import(packageName) as T;
  } catch {
    // Package not found, try to install
    const installed = await autoInstallPackage(packageName, options);
    if (installed) {
      try {
        return await importAutoInstalled<T>(packageName);
      } catch {
        console.error(`[claude-flow] ${packageName} installed but failed to load. Restart MCP server.`);
        return null;
      }
    }
    return null;
  }
}

/**
 * Check if a package is available without installing
 */
export async function isPackageAvailable(packageName: string): Promise<boolean> {
  try {
    await import(packageName);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reset install attempts (useful for testing)
 */
export function resetInstallAttempts(): void {
  installAttempts.clear();
}

/**
 * Optional package dependencies and their purposes
 */
export const OPTIONAL_PACKAGES = {
  '@claude-flow/aidefence': {
    description: 'AI manipulation defense (prompt injection, PII detection)',
    tools: ['aidefence_scan', 'aidefence_analyze', 'aidefence_stats', 'aidefence_learn'],
  },
  '@claude-flow/embeddings': {
    description: 'Vector embeddings with ONNX support',
    tools: ['embeddings_generate', 'embeddings_search', 'embeddings_batch'],
  },
  'onnxruntime-node': {
    description: 'ONNX runtime for neural network inference',
    tools: ['neural_*'],
  },
} as const;

export default {
  autoInstallPackage,
  importAutoInstalled,
  tryImportOrInstall,
  isPackageAvailable,
  resetInstallAttempts,
  OPTIONAL_PACKAGES,
};
