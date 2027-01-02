import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { swarmCommand } from '../src/commands/swarm.js';
import { output } from '../src/output.js';
import type { CommandContext } from '../src/types.js';

const initCommand = swarmCommand.subcommands!.find((command) => command.name === 'init')!;
const stopCommand = swarmCommand.subcommands!.find((command) => command.name === 'stop')!;

describe('swarm stop with an id the swarm store does not know', () => {
  let projectRoot: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    projectRoot = mkdtempSync(join(tmpdir(), 'ruflo-swarm-stop-'));
    process.chdir(projectRoot);
    for (const method of ['writeln', 'printInfo', 'printSuccess', 'printError', 'printTable', 'printBox', 'printJson'] as const) {
      vi.spyOn(output, method).mockImplementation(() => {});
    }
  });

  afterEach(() => {
    process.chdir(previousCwd);
    rmSync(projectRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const context = (args: string[], flags: Record<string, unknown> = {}): CommandContext => ({
    args,
    flags: { _: [], ...flags },
    cwd: projectRoot,
    interactive: false,
  });

  const localState = () => JSON.parse(readFileSync(join(projectRoot, '.swarm', 'state.json'), 'utf-8'));
  const storedSwarm = (id: string) => JSON.parse(
    readFileSync(join(projectRoot, '.claude-flow', 'swarm', 'swarm-state.json'), 'utf-8'),
  ).swarms[id];

  it('fails and leaves the current swarm running', async () => {
    const init = await initCommand.action!(context([], { topology: 'hierarchical', 'max-agents': 4 }));
    expect(init.success).toBe(true);
    const swarmId = localState().id as string;

    const result = await stopCommand.action!(context(['swarm-does-not-exist'], { force: true }));

    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(output.printError).toHaveBeenCalledWith(
      'Failed to stop swarm swarm-does-not-exist: Swarm swarm-does-not-exist not found',
    );
    expect(output.printSuccess).not.toHaveBeenCalledWith(expect.stringContaining('stopped'));
    expect(localState().status).not.toBe('stopped');
    expect(storedSwarm(swarmId).status).toBe('running');
  });

  it('still stops the current swarm by its id', async () => {
    await initCommand.action!(context([], { topology: 'hierarchical', 'max-agents': 4 }));
    const swarmId = localState().id as string;

    const result = await stopCommand.action!(context([swarmId], { force: true }));

    expect(result).toMatchObject({ success: true, data: { swarmId, stopped: true } });
    expect(localState().status).toBe('stopped');
    expect(storedSwarm(swarmId).status).toBe('terminated');
  });

  it('still stops a swarm that only exists in .swarm/state.json', async () => {
    // `swarm start` persists its own id, which the MCP store never sees.
    mkdirSync(join(projectRoot, '.swarm'), { recursive: true });
    writeFileSync(join(projectRoot, '.swarm', 'state.json'), JSON.stringify({
      id: 'swarm-local', swarmId: 'swarm-local', status: 'initialized',
    }));

    const result = await stopCommand.action!(context(['swarm-local'], { force: true }));

    expect(result).toMatchObject({ success: true, data: { swarmId: 'swarm-local', stopped: true } });
    expect(localState().status).toBe('stopped');
  });
});
