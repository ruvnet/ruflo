import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../src/mcp-tools/types.js', () => ({
  getProjectCwd: () => process.env.CLAUDE_FLOW_CWD || process.cwd(),
}));
vi.mock('../src/mcp-tools/validate-input.js', () => ({
  validateAgentSpawn: async () => ({ valid: true, errors: [] }),
  validateIdentifier: (value: unknown, label: string) => typeof value === 'string' && value.length > 0
    ? { valid: true, sanitized: value }
    : { valid: false, sanitized: '', error: `${label} must be a non-empty string` },
  validateText: (value: unknown, label: string) => typeof value === 'string'
    ? { valid: true, sanitized: value }
    : { valid: false, sanitized: '', error: `${label} must be a string` },
}));

import { generateSettings } from '../src/init/settings-generator.js';
import { DEFAULT_INIT_OPTIONS } from '../src/init/types.js';
import { mergeSettingsForUpgrade } from '../src/init/executor.js';
import { generateHookHandler } from '../src/init/helpers-generator.js';
import { helperHookCommand } from '../src/init/helper-commands.js';
import { agentTools } from '../src/mcp-tools/agent-tools.js';
import * as swarmRegistry from '../src/mcp-tools/swarm-tools.js';

const here = dirname(fileURLToPath(import.meta.url));
const helper = join(here, '../.claude/helpers/hook-handler.cjs');
const bundledSettings = join(here, '../.claude/settings.json');
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'ruflo-5263-'));
  roots.push(root);
  return root;
}

function seedSwarm(root: string, overrides: Record<string, unknown> = {}): void {
  const dir = join(root, '.claude-flow', 'swarm');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'swarm-state.json'), JSON.stringify({
    swarms: {
      'swarm-old': {
        swarmId: 'swarm-old', topology: 'mesh', maxAgents: 8, status: 'running',
        agents: [], tasks: [], config: {}, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: new Date().toISOString(),
      },
      'swarm-new': {
        swarmId: 'swarm-new', topology: 'mesh', maxAgents: 4, status: 'running',
        agents: [], tasks: [], config: {}, createdAt: '2026-02-01T00:00:00.000Z', updatedAt: new Date().toISOString(),
        ...overrides,
      },
    },
    version: '3.0.0',
  }, null, 2));
}

function runHook(
  root: string,
  command: 'subagent-start' | 'subagent-stop',
  extra: Record<string, unknown> = {},
  env: Record<string, string> = {},
) {
  const result = spawnSync(process.execPath, [helper, command], {
    cwd: root,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ...env },
    input: JSON.stringify({
      session_id: 'session-5263', transcript_path: join(root, 'transcript.jsonl'), cwd: root,
      hook_event_name: command === 'subagent-start' ? 'SubagentStart' : 'SubagentStop',
      agent_id: 'agent-123', agent_type: 'Explore', ...extra,
    }),
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  return result;
}

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, 'utf8'));
}

async function spawnAgent(root: string, agentId: string): Promise<Record<string, any>> {
  vi.stubEnv('CLAUDE_FLOW_CWD', root);
  return agentTools.find(tool => tool.name === 'agent_spawn')!.handler({
    agentType: 'coder', agentId, swarmId: 'swarm-new',
  }) as Promise<Record<string, any>>;
}

function addSwarmMember(root: string, agentId: string): boolean {
  vi.stubEnv('CLAUDE_FLOW_CWD', root);
  return swarmRegistry.addAgentToSwarm('swarm-new', agentId);
}

function seedAgent(root: string, agentId: string): void {
  const dir = join(root, '.claude-flow', 'agents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'store.json'), JSON.stringify({
    agents: {
      [agentId]: {
        agentId, agentType: 'Explore', status: 'idle', health: 1,
        taskCount: 0, config: { source: 'claude-code-subagent' },
        createdAt: new Date().toISOString(),
      },
    },
    version: '3.0.0',
  }, null, 2));
}

describe('#5263 Claude Code subagent swarm registration', () => {
  it('preserves a helper registration when agent_spawn runs second', async () => {
    const root = project();
    seedSwarm(root);
    expect(addSwarmMember(root, 'claude-code-first')).toBe(true);
    expect((await spawnAgent(root, 'mcp-second')).success).toBe(true);
    expect(readJson(join(root, '.claude-flow/swarm/swarm-state.json')).swarms['swarm-new'].agents)
      .toEqual(['claude-code-first', 'mcp-second']);
  });

  it('preserves an agent_spawn registration when the helper runs second', async () => {
    const root = project();
    seedSwarm(root);
    expect((await spawnAgent(root, 'mcp-first')).success).toBe(true);
    expect(addSwarmMember(root, 'claude-code-second')).toBe(true);
    expect(readJson(join(root, '.claude-flow/swarm/swarm-state.json')).swarms['swarm-new'].agents)
      .toEqual(['mcp-first', 'claude-code-second']);
  });

  it('counts a helper-registered live subagent when enforcing maxAgents', async () => {
    const root = project();
    seedSwarm(root, { maxAgents: 1 });
    seedAgent(root, 'claude-code-live');
    expect(addSwarmMember(root, 'claude-code-live')).toBe(true);

    const refused = await spawnAgent(root, 'mcp-refused');
    expect(refused).toMatchObject({
      success: false,
      error: 'Swarm swarm-new is full: 1/1 agents. Terminate an agent (agent_terminate) or init a swarm with a larger maxAgents.',
      swarmId: 'swarm-new', agentCount: 1, maxAgents: 1,
    });
    expect(readJson(join(root, '.claude-flow/swarm/swarm-state.json')).swarms['swarm-new'].agents)
      .toEqual(['claude-code-live']);
  });

  it('reloads after default-swarm selection so an intervening helper member survives', async () => {
    const root = project();
    seedSwarm(root);
    vi.stubEnv('CLAUDE_FLOW_CWD', root);
    const originalLoad = swarmRegistry.loadSwarmStore;
    let loads = 0;
    vi.spyOn(swarmRegistry, 'loadSwarmStore').mockImplementation(() => {
      const snapshot = originalLoad();
      if (++loads === 1) swarmRegistry.addAgentToSwarm('swarm-new', 'claude-code-between');
      return snapshot;
    });

    const result = await agentTools.find(tool => tool.name === 'agent_spawn')!.handler({
      agentType: 'coder', agentId: 'mcp-after-interleave',
    }) as Record<string, any>;
    expect(result.success).toBe(true);
    expect(readJson(join(root, '.claude-flow/swarm/swarm-state.json')).swarms['swarm-new'].agents)
      .toEqual(['claude-code-between', 'mcp-after-interleave']);
  });

  it('re-reads under the swarm lock before persisting orphan reconciliation', () => {
    const root = project();
    seedSwarm(root, { pid: 0x7fffffff });
    vi.stubEnv('CLAUDE_FLOW_CWD', root);
    const statePath = join(root, '.claude-flow/swarm/swarm-state.json');
    let registered = false;
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid === 0x7fffffff) {
        if (!registered) {
          registered = true;
          const fresh = readJson(statePath);
          fresh.swarms['swarm-old'].agents.push('claude-code-during-reconcile');
          writeFileSync(statePath, JSON.stringify(fresh, null, 2));
        }
        throw Object.assign(new Error('dead process'), { code: 'ESRCH' });
      }
      return true;
    }) as typeof process.kill);

    const loaded = swarmRegistry.loadSwarmStore();
    expect(loaded.swarms['swarm-old'].agents).toEqual(['claude-code-during-reconcile']);
    const persisted = readJson(statePath);
    expect(persisted.swarms['swarm-old'].agents).toEqual(['claude-code-during-reconcile']);
    expect(persisted.swarms['swarm-new'].status).toBe('terminated');
  });

  it('preserves a helper registration made while swarm_shutdown terminates agents', async () => {
    const root = project();
    seedSwarm(root, { agents: ['existing'] });
    seedAgent(root, 'existing');
    vi.stubEnv('CLAUDE_FLOW_CWD', root);
    const terminateAgent = agentTools.find(tool => tool.name === 'agent_terminate')!;
    vi.spyOn(terminateAgent, 'handler').mockImplementation(async () => {
      expect(swarmRegistry.addAgentToSwarm('swarm-new', 'claude-code-during-shutdown')).toBe(true);
      return { success: true };
    });

    const result = await swarmRegistry.swarmTools.find(tool => tool.name === 'swarm_shutdown')!.handler({
      swarmId: 'swarm-new', graceful: true,
    }) as Record<string, any>;
    expect(result).toMatchObject({
      success: true, swarmId: 'swarm-new', terminated: true, graceful: true, agentsTerminated: 1,
    });
    const persisted = readJson(join(root, '.claude-flow/swarm/swarm-state.json'));
    expect(persisted.swarms['swarm-new'].status).toBe('terminated');
    expect(persisted.swarms['swarm-new'].agents)
      .toEqual(['existing', 'claude-code-during-shutdown']);
    expect(result.terminatedAt).toBe(persisted.swarms['swarm-new'].updatedAt);
  });

  it('registers in the most recently created running swarm and canonical agent store', () => {
    const root = project();
    seedSwarm(root);
    const originalUpdatedAt = readJson(join(root, '.claude-flow/swarm/swarm-state.json')).swarms['swarm-new'].updatedAt;

    expect(runHook(root, 'subagent-start').stdout).toContain('[OK]');

    const swarm = readJson(join(root, '.claude-flow/swarm/swarm-state.json'));
    expect(swarm.swarms['swarm-old'].agents).toEqual([]);
    expect(swarm.swarms['swarm-new'].agents).toEqual(['claude-code-agent-123']);
    expect(swarm.swarms['swarm-new'].updatedAt).toBe(originalUpdatedAt);
    const agents = readJson(join(root, '.claude-flow/agents/store.json'));
    expect(agents.version).toBe('3.0.0');
    expect(agents.agents['claude-code-agent-123']).toMatchObject({
      agentId: 'claude-code-agent-123', agentType: 'Explore', status: 'idle', health: 1,
      taskCount: 0, config: { source: 'claude-code-subagent', claudeCodeAgentId: 'agent-123' },
    });
  });

  it('is idempotent when SubagentStart is retried', () => {
    const root = project();
    seedSwarm(root);
    runHook(root, 'subagent-start');
    runHook(root, 'subagent-start');
    const swarm = readJson(join(root, '.claude-flow/swarm/swarm-state.json'));
    expect(swarm.swarms['swarm-new'].agents).toEqual(['claude-code-agent-123']);
    expect(Object.keys(readJson(join(root, '.claude-flow/agents/store.json')).agents)).toEqual(['claude-code-agent-123']);
  });

  it('restarts a terminated record when the same Claude Code subagent resumes', () => {
    const root = project();
    seedSwarm(root);
    runHook(root, 'subagent-start');
    runHook(root, 'subagent-stop');
    expect(readJson(join(root, '.claude-flow/agents/store.json')).agents['claude-code-agent-123'].status).toBe('terminated');
    expect(runHook(root, 'subagent-start').stdout).toContain('[OK]');
    expect(readJson(join(root, '.claude-flow/agents/store.json')).agents['claude-code-agent-123'].status).toBe('idle');
    expect(readJson(join(root, '.claude-flow/swarm/swarm-state.json')).swarms['swarm-new'].agents)
      .toEqual(['claude-code-agent-123']);
  });

  it('does nothing when every swarm is terminated', () => {
    const root = project();
    seedSwarm(root, { status: 'terminated' });
    const statePath = join(root, '.claude-flow/swarm/swarm-state.json');
    const state = readJson(statePath);
    state.swarms['swarm-old'].status = 'terminated';
    writeFileSync(statePath, JSON.stringify(state, null, 2));

    expect(runHook(root, 'subagent-start').stdout).toContain('[OK]');
    expect(existsSync(join(root, '.claude-flow/agents/store.json'))).toBe(false);
    expect(readJson(statePath).swarms['swarm-new'].agents).toEqual([]);
  });

  it('refuses registration when live agents fill maxAgents', () => {
    const root = project();
    seedSwarm(root, { maxAgents: 1, agents: ['existing'] });
    const agentsDir = join(root, '.claude-flow', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, 'store.json'), JSON.stringify({
      agents: { existing: { agentId: 'existing', agentType: 'coder', status: 'busy', health: 1, taskCount: 0, config: {}, createdAt: '2026-01-01T00:00:00.000Z' } },
      version: '3.0.0',
    }, null, 2));

    expect(runHook(root, 'subagent-start').stdout).toContain('[WARN]');
    expect(readJson(join(root, '.claude-flow/swarm/swarm-state.json')).swarms['swarm-new'].agents).toEqual(['existing']);
    expect(readJson(join(agentsDir, 'store.json')).agents['claude-code-agent-123']).toBeUndefined();
  });

  it('skips a running swarm whose recorded host pid is dead', () => {
    const root = project();
    seedSwarm(root, { pid: 0x7fffffff });
    runHook(root, 'subagent-start');
    const swarm = readJson(join(root, '.claude-flow/swarm/swarm-state.json'));
    expect(swarm.swarms['swarm-new'].agents).toEqual([]);
    expect(swarm.swarms['swarm-new'].status).toBe('running');
    expect(swarm.swarms['swarm-old'].agents).toEqual(['claude-code-agent-123']);
  });

  it('prefers CLAUDE_FLOW_CWD over the project directory and payload cwd', () => {
    const flowRoot = project();
    const otherRoot = project();
    seedSwarm(flowRoot);
    runHook(otherRoot, 'subagent-start', { cwd: otherRoot }, { CLAUDE_FLOW_CWD: flowRoot });
    expect(readJson(join(flowRoot, '.claude-flow/swarm/swarm-state.json')).swarms['swarm-new'].agents)
      .toEqual(['claude-code-agent-123']);
    expect(existsSync(join(otherRoot, '.claude-flow'))).toBe(false);
  });

  it('rejects unsafe or prototype-like Claude Code agent ids', () => {
    const root = project();
    seedSwarm(root);
    expect(runHook(root, 'subagent-start', { agent_id: '__proto__' }).stdout).toContain('[WARN]');
    expect(existsSync(join(root, '.claude-flow/agents/store.json'))).toBe(false);
  });

  it('marks a registered subagent terminated and records completion details', () => {
    const root = project();
    seedSwarm(root);
    runHook(root, 'subagent-start');
    expect(runHook(root, 'subagent-stop', {
      agent_transcript_path: join(root, 'agent-transcript.jsonl'), stop_hook_active: true,
    }).stdout).toContain('[OK] Task completed');

    const record = readJson(join(root, '.claude-flow/agents/store.json')).agents['claude-code-agent-123'];
    expect(record.status).toBe('terminated');
    expect(record.lastResult).toMatchObject({
      source: 'claude-code-subagent', stopHookActive: true,
      agentTranscriptPath: join(root, 'agent-transcript.jsonl'),
    });
    expect(Date.parse(record.lastResult.completedAt)).not.toBeNaN();
    expect(readJson(join(root, '.claude-flow/swarm/swarm-state.json')).swarms['swarm-new'].agents).toEqual(['claude-code-agent-123']);
  });

  it('wires generated and bundled settings to the lifecycle commands', () => {
    const generated = generateSettings(DEFAULT_INIT_OPTIONS) as any;
    expect(generated.hooks.SubagentStart[0].hooks[0].command).toContain('subagent-start');
    expect(generated.hooks.SubagentStop[0].hooks[0].command).toContain('subagent-stop');

    const bundled = readJson(bundledSettings);
    expect(bundled.hooks.SubagentStart[0].hooks[0].command).toContain('subagent-start');
    expect(bundled.hooks.SubagentStart[0].hooks[0].command).not.toMatch(/hook-handler\.cjs.*status(?:\s|$)/);
    expect(bundled.hooks.SubagentStop[0].hooks[0].command).toContain('subagent-stop');
  });

  it('migrates only the stale SubagentStart status command', () => {
    const stale = 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/hook-handler.cjs" status';
    const custom = 'node custom-subagent-stop.cjs';
    const { merged } = mergeSettingsForUpgrade({ hooks: {
      SubagentStart: [{ hooks: [{ type: 'command', command: stale }] }],
      SubagentStop: [{ hooks: [{ type: 'command', command: custom }] }],
    } });
    const hooks = merged.hooks as any;
    expect(hooks.SubagentStart[0].hooks[0].command).toContain('subagent-start');
    expect(hooks.SubagentStop[0].hooks[0].command).toBe(custom);
  });

  it('migrates exact generated quoted/sh/cmd lifecycle commands and adds a missing stop group', () => {
    const quotedStatus = 'node "$CLAUDE_PROJECT_DIR/.claude/helpers/hook-handler.cjs" status';
    const shStatus = helperHookCommand('.claude/helpers/hook-handler.cjs', 'status', 'project', false);
    const cmdPostTask = 'cmd /c node %CLAUDE_PROJECT_DIR%/.claude/helpers/hook-handler.cjs post-task';
    for (const status of [quotedStatus, shStatus]) {
      const { merged } = mergeSettingsForUpgrade({ hooks: {
        SubagentStart: [{ hooks: [{ type: 'command', command: status }] }],
        SubagentStop: [{ hooks: [{ type: 'command', command: cmdPostTask }] }],
      } });
      const hooks = merged.hooks as any;
      expect(hooks.SubagentStart[0].hooks[0].command).toContain('subagent-start');
      expect(hooks.SubagentStop[0].hooks[0].command).toContain('subagent-stop');
    }

    const { merged } = mergeSettingsForUpgrade({ hooks: {
      SubagentStart: [{ hooks: [{ type: 'command', command: quotedStatus }] }],
    } });
    expect((merged.hooks as any).SubagentStop[0].hooks[0].command).toContain('subagent-stop');
  });

  it('never overwrites a custom chained command that merely ends in status', () => {
    const custom = 'node custom.cjs && node "$CLAUDE_PROJECT_DIR/.claude/helpers/hook-handler.cjs" status';
    const { merged } = mergeSettingsForUpgrade({ hooks: {
      SubagentStart: [{ hooks: [{ type: 'command', command: custom }] }],
    } });
    expect((merged.hooks as any).SubagentStart[0].hooks[0].command).toBe(custom);
    expect((merged.hooks as any).SubagentStop).toBeUndefined();
  });

  it('fallback generated helper handles subagent start and gives stop the post-task feedback behavior', () => {
    const root = project();
    const fallback = join(root, 'hook-handler.cjs');
    const marker = join(root, 'feedback.txt');
    writeFileSync(fallback, generateHookHandler());
    writeFileSync(join(root, 'intelligence.cjs'),
      `exports.feedback = value => require('fs').appendFileSync(${JSON.stringify(marker)}, String(value) + '\\n');\n`);
    const run = (command: string) => spawnSync(process.execPath, [fallback, command], {
      cwd: root, input: JSON.stringify({ tool_response: 'ok' }), encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, CI: '1' },
    });
    expect(run('subagent-start').stdout).toContain('[OK] Subagent started');
    const postTask = run('post-task');
    const subagentStop = run('subagent-stop');
    expect(subagentStop.stdout).toBe(postTask.stdout);
    expect(readFileSync(marker, 'utf8')).toBe('true\ntrue\n');
  });

  it('runs stop feedback before the bounded two-second registry lock wait', () => {
    const source = readFileSync(helper, 'utf8');
    expect(source).toContain('const STORE_LOCK_WAIT_MS = 2_000;');
    const stop = source.slice(source.indexOf("'subagent-stop':"), source.indexOf("'post-task':"));
    expect(stop.indexOf('intelligence.feedback(!toolFailed)')).toBeLessThan(stop.indexOf('completeClaudeSubagent(hookInput)'));
  });
});
