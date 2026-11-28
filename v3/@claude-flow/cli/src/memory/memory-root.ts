/** Uncached memory-directory authority for an explicit project directory. */
import * as fs from 'fs';
import * as path from 'path';

export function resolveMemoryRoot(cwd: string): string {
  const envPath = process.env.CLAUDE_FLOW_MEMORY_PATH;
  if (envPath && envPath.trim().length > 0) return path.resolve(cwd, envPath);

  const configCandidates = [
    path.resolve(cwd, 'claude-flow.config.json'),
    path.resolve(cwd, '.claude-flow', 'config.json'),
  ];
  for (const configPath of configCandidates) {
    if (!fs.existsSync(configPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const fromConfig: unknown = raw?.memory?.persistPath ?? raw?.memory?.path;
      if (typeof fromConfig === 'string' && fromConfig.trim().length > 0) {
        return path.resolve(cwd, fromConfig);
      }
    } catch {
      /* malformed config — fall through to default */
    }
  }
  return path.resolve(cwd, '.swarm');
}

/** Where a configured `memory.backend` value came from. */
export interface ConfiguredMemoryBackend {
  value: string;
  source: string;
}

/**
 * #5157: what the store actually runs, whatever `memory.backend` says. The
 * runtime has no backend selector: entries always go to the sql.js store,
 * with the AgentDB bridge layered on top when it loads.
 */
export const EFFECTIVE_MEMORY_BACKEND = 'hybrid';

/**
 * #5157: report the `memory.backend` a user configured so `config set` and
 * `memory stats` can say it is not applied. Same sources and order as
 * resolveMemoryRoot (env first, then the two JSON config files). The legacy
 * `memory.type` name is read too. Never throws.
 */
export function resolveConfiguredMemoryBackend(cwd: string): ConfiguredMemoryBackend | null {
  for (const name of ['CLAUDE_FLOW_MEMORY_BACKEND', 'CLAUDE_FLOW_MEMORY_TYPE']) {
    const value = process.env[name]?.trim();
    if (value) return { value, source: name };
  }
  for (const file of ['claude-flow.config.json', path.join('.claude-flow', 'config.json')]) {
    const configPath = path.resolve(cwd, file);
    if (!fs.existsSync(configPath)) continue;
    try {
      const memory = JSON.parse(fs.readFileSync(configPath, 'utf-8'))?.memory;
      for (const key of ['backend', 'type']) {
        const value: unknown = memory?.[key];
        if (typeof value === 'string' && value.trim()) {
          return { value: value.trim(), source: `${file}#memory.${key}` };
        }
      }
    } catch {
      /* malformed config — nothing configured we can read */
    }
  }
  return null;
}

/** #5157: one sentence explaining that a configured backend is not applied. */
export function memoryBackendNotAppliedMessage(value: string): string {
  return `memory.backend = ${value} is stored but not applied: the memory store always uses ` +
    `the sql.js store with the AgentDB bridge when it loads (${EFFECTIVE_MEMORY_BACKEND}). ` +
    'Use memory.persistPath to change where it is stored.';
}
