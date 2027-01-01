/**
 * Regression tests for environment variable loading in ConfigLoader / loadConfig.
 *
 * loadEnvConfig() previously spread default config objects after `...config.*`
 * when applying CLAUDE_FLOW_DATA_DIR and CLAUDE_FLOW_MCP_PORT, silently
 * clobbering earlier env overrides (CLAUDE_FLOW_MAX_AGENTS and
 * CLAUDE_FLOW_MCP_TRANSPORT).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigLoader, loadConfig } from '../src/core/config/loader.js';
import { defaultSystemConfig } from '../src/core/config/defaults.js';

const ENV_KEYS = [
  'CLAUDE_FLOW_MAX_AGENTS',
  'CLAUDE_FLOW_DATA_DIR',
  'CLAUDE_FLOW_MEMORY_TYPE',
  'CLAUDE_FLOW_MCP_TRANSPORT',
  'CLAUDE_FLOW_MCP_PORT',
  'CLAUDE_FLOW_SWARM_TOPOLOGY',
  'HOME',
] as const;

describe('ConfigLoader environment variable overrides', () => {
  const savedEnv = new Map<string, string | undefined>();
  let tempRoot: string;
  let workDir: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }

    tempRoot = mkdtempSync(join(tmpdir(), 'ruflo-config-loader-env-'));
    workDir = join(tempRoot, 'work');
    mkdirSync(workDir, { recursive: true });

    // Isolate default search paths (cwd, cwd/.., $HOME/.claude-flow) from any
    // config files that may exist on the host machine or repository root.
    vi.spyOn(process, 'cwd').mockReturnValue(workDir);
    process.env.HOME = tempRoot;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('preserves CLAUDE_FLOW_MAX_AGENTS when CLAUDE_FLOW_DATA_DIR is also set', async () => {
    process.env.CLAUDE_FLOW_MAX_AGENTS = '42';
    process.env.CLAUDE_FLOW_DATA_DIR = '/custom/data';

    const loaded = await new ConfigLoader().load();

    expect(loaded.source).toBe('env');
    expect(loaded.config.orchestrator.lifecycle.maxConcurrentAgents).toBe(42);
    expect(loaded.config.orchestrator.session.dataDir).toBe('/custom/data');
    expect(loaded.config.orchestrator.session.persistSessions).toBe(
      defaultSystemConfig.orchestrator.session.persistSessions,
    );
    expect(loaded.config.orchestrator.health).toEqual(defaultSystemConfig.orchestrator.health);
    expect(loaded.config.orchestrator.lifecycle.spawnTimeout).toBe(
      defaultSystemConfig.orchestrator.lifecycle.spawnTimeout,
    );
  });

  it('preserves CLAUDE_FLOW_MCP_TRANSPORT when CLAUDE_FLOW_MCP_PORT is also set', async () => {
    process.env.CLAUDE_FLOW_MCP_TRANSPORT = 'http';
    process.env.CLAUDE_FLOW_MCP_PORT = '8080';

    const loaded = await new ConfigLoader().load();

    expect(loaded.source).toBe('env');
    expect(loaded.config.mcp?.transport.type).toBe('http');
    expect(loaded.config.mcp?.transport.port).toBe(8080);
    expect(loaded.config.mcp?.name).toBe(defaultSystemConfig.mcp?.name);
    expect(loaded.config.mcp?.version).toBe(defaultSystemConfig.mcp?.version);
  });

  it('applies defaults when only CLAUDE_FLOW_DATA_DIR or CLAUDE_FLOW_MCP_PORT is set', async () => {
    process.env.CLAUDE_FLOW_DATA_DIR = '/only/data';
    process.env.CLAUDE_FLOW_MCP_PORT = '3456';

    const loaded = await new ConfigLoader().load();

    expect(loaded.source).toBe('env');
    expect(loaded.config.orchestrator.session.dataDir).toBe('/only/data');
    expect(loaded.config.orchestrator.lifecycle.maxConcurrentAgents).toBe(
      defaultSystemConfig.orchestrator.lifecycle.maxConcurrentAgents,
    );
    expect(loaded.config.mcp?.transport.type).toBe(defaultSystemConfig.mcp?.transport.type);
    expect(loaded.config.mcp?.transport.port).toBe(3456);
  });

  it('combines all supported CLAUDE_FLOW_* environment overrides together', async () => {
    process.env.CLAUDE_FLOW_MAX_AGENTS = '64';
    process.env.CLAUDE_FLOW_DATA_DIR = '/srv/ruflo';
    process.env.CLAUDE_FLOW_MEMORY_TYPE = 'sqlite';
    process.env.CLAUDE_FLOW_MCP_TRANSPORT = 'websocket';
    process.env.CLAUDE_FLOW_MCP_PORT = '9443';
    process.env.CLAUDE_FLOW_SWARM_TOPOLOGY = 'mesh';

    const loaded = await loadConfig();

    expect(loaded.source).toBe('env');
    expect(loaded.config.orchestrator.lifecycle.maxConcurrentAgents).toBe(64);
    expect(loaded.config.orchestrator.session.dataDir).toBe('/srv/ruflo');
    expect(loaded.config.memory?.type).toBe('sqlite');
    expect(loaded.config.mcp?.transport.type).toBe('websocket');
    expect(loaded.config.mcp?.transport.port).toBe(9443);
    expect(loaded.config.swarm?.topology).toBe('mesh');
  });

  it('falls back to default MCP transport when CLAUDE_FLOW_MCP_TRANSPORT is invalid and port is set', async () => {
    process.env.CLAUDE_FLOW_MCP_TRANSPORT = 'invalid-transport';
    process.env.CLAUDE_FLOW_MCP_PORT = '8081';

    const loaded = await new ConfigLoader().load();

    expect(loaded.source).toBe('env');
    expect(loaded.config.mcp?.transport.type).toBe('stdio');
    expect(loaded.config.mcp?.transport.port).toBe(8081);
  });
});
