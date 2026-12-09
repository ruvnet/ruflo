import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { swarmTools, addAgentToSwarm } from '../src/mcp-tools/swarm-tools.js';

let workspace: string;
const call = (name: string, input: Record<string, unknown> = {}) =>
  swarmTools.find((tool) => tool.name === name)!.handler(input);

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'swarm-topology-connections-'));
  vi.stubEnv('CLAUDE_FLOW_CWD', workspace);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(workspace, { recursive: true, force: true });
});

describe('swarm topology connection graph (dream-cycle 2026-12-09)', () => {
  it('star: hub connects to every spoke, each spoke connects only to the hub', async () => {
    const init = (await call('swarm_init', { topology: 'star', maxAgents: 5 })) as { swarmId: string };
    for (const agentId of ['hub-candidate', 'spoke-a', 'spoke-b', 'spoke-c']) {
      addAgentToSwarm(init.swarmId, agentId);
    }
    const status = (await call('swarm_status', { swarmId: init.swarmId })) as {
      connections: Record<string, string[]>;
    };
    expect(status.connections['hub-candidate'].sort()).toEqual(['spoke-a', 'spoke-b', 'spoke-c']);
    expect(status.connections['spoke-a']).toEqual(['hub-candidate']);
    expect(status.connections['spoke-b']).toEqual(['hub-candidate']);
    expect(status.connections['spoke-c']).toEqual(['hub-candidate']);
  });

  it('mesh: every agent connects to every other agent (all-pairs)', async () => {
    const init = (await call('swarm_init', { topology: 'mesh', maxAgents: 5 })) as { swarmId: string };
    for (const agentId of ['a', 'b', 'c']) addAgentToSwarm(init.swarmId, agentId);
    const status = (await call('swarm_status', { swarmId: init.swarmId })) as {
      connections: Record<string, string[]>;
    };
    expect(status.connections['a'].sort()).toEqual(['b', 'c']);
    expect(status.connections['b'].sort()).toEqual(['a', 'c']);
    expect(status.connections['c'].sort()).toEqual(['a', 'b']);
  });

  it('star and mesh produce structurally different graphs for the same agent sequence', async () => {
    const agents = ['x', 'y', 'z', 'w'];
    const star = (await call('swarm_init', { topology: 'star', maxAgents: 5 })) as { swarmId: string };
    const mesh = (await call('swarm_init', { topology: 'mesh', maxAgents: 5 })) as { swarmId: string };
    for (const agentId of agents) {
      addAgentToSwarm(star.swarmId, agentId);
      addAgentToSwarm(mesh.swarmId, agentId);
    }
    const starStatus = (await call('swarm_status', { swarmId: star.swarmId })) as {
      connections: Record<string, string[]>;
    };
    const meshStatus = (await call('swarm_status', { swarmId: mesh.swarmId })) as {
      connections: Record<string, string[]>;
    };
    const degree = (connections: Record<string, string[]>) =>
      Object.values(connections)
        .map((peers) => peers.length)
        .sort((a, b) => a - b);
    // star: one hub of degree N-1, N-1 spokes of degree 1. mesh: every node degree N-1.
    expect(degree(starStatus.connections)).toEqual([1, 1, 1, 3]);
    expect(degree(meshStatus.connections)).toEqual([3, 3, 3, 3]);
  });

  it('other topologies keep the pre-existing behavior: no connection graph is computed', async () => {
    const init = (await call('swarm_init', { topology: 'hierarchical-mesh', maxAgents: 5 })) as { swarmId: string };
    addAgentToSwarm(init.swarmId, 'solo');
    const status = (await call('swarm_status', { swarmId: init.swarmId })) as {
      connections?: Record<string, string[]>;
    };
    expect(status.connections).toBeUndefined();
  });
});
