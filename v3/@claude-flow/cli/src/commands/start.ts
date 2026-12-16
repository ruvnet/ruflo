/**
 * V3 CLI Start Command
 * System startup for Claude Flow orchestration
 */

import type { Command, CommandContext, CommandResult } from '../types.js';
import { output } from '../output.js';
import { confirm, select } from '../prompt.js';
import { callMCPTool, MCPClientError } from '../mcp-client.js';
import * as fs from 'fs';
import * as path from 'path';
import { runStartAll } from './start-all.js';

// Default configuration
const DEFAULT_PORT = 3000;
const DEFAULT_TOPOLOGY = 'hierarchical-mesh';
const DEFAULT_MAX_AGENTS = 15;

// Check if project is initialized
export function isInitialized(cwd: string): boolean {
  const configPath = path.join(cwd, '.claude-flow', 'config.yaml');
  return fs.existsSync(configPath);
}

// Simple YAML parser for config (basic implementation)
function parseSimpleYaml(content: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = content.split(/\r?\n/);
  const stack: Array<{ indent: number; obj: Record<string, unknown>; key?: string }> = [
    { indent: -1, obj: result }
  ];

  for (const line of lines) {
    // Skip comments and empty lines
    if (line.trim().startsWith('#') || line.trim() === '') continue;

    const match = line.match(/^(\s*)(\w+):\s*(.*)$/);
    if (!match) continue;

    const indent = match[1].length;
    const key = match[2];
    let value: unknown = match[3].trim();

    // Parse value
    if (value === '' || value === undefined) {
      value = {};
    } else if (value === 'true') {
      value = true;
    } else if (value === 'false') {
      value = false;
    } else if (value === 'null') {
      value = null;
    } else if (!isNaN(Number(value as string)) && value !== '') {
      value = Number(value);
    } else if (typeof value === 'string' && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }

    // Find parent based on indentation
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    const parent = stack[stack.length - 1].obj;

    if (typeof value === 'object' && value !== null) {
      parent[key] = value;
      stack.push({ indent, obj: value as Record<string, unknown>, key });
    } else {
      parent[key] = value;
    }
  }

  return result;
}

// Load configuration
function loadConfig(cwd: string): Record<string, unknown> | null {
  const configPath = path.join(cwd, '.claude-flow', 'config.yaml');
  if (!fs.existsSync(configPath)) return null;

  try {
    const content = fs.readFileSync(configPath, 'utf-8');
    return parseSimpleYaml(content);
  } catch {
    return null;
  }
}

// Main start action
export const startAction = async (ctx: CommandContext): Promise<CommandResult> => {
  const daemon = ctx.flags.daemon as boolean;
  const port = ctx.flags.port as number | undefined;
  const topology = ctx.flags.topology as string | undefined;
  const skipMcp = ctx.flags.skipMcp as boolean;
  const cwd = ctx.cwd;

  // Check initialization
  if (!isInitialized(cwd)) {
    output.printError('RuFlo is not initialized in this directory');
    output.printInfo('Run "ruflo init" first to initialize');
    return { success: false, exitCode: 1 };
  }

  // Load configuration
  const config = loadConfig(cwd);
  const swarmConfig = (config?.swarm as Record<string, unknown>) || {};
  const mcpConfig = (config?.mcp as Record<string, unknown>) || {};

  const finalTopology = topology || (swarmConfig.topology as string) || DEFAULT_TOPOLOGY;
  const maxAgents = (swarmConfig.maxAgents as number) || DEFAULT_MAX_AGENTS;
  const autoStartMcp = (mcpConfig.autoStart as boolean) !== false && !skipMcp;
  const configPort = [mcpConfig.port, mcpConfig.serverPort].find((value) => typeof value === 'number') as number | undefined;
  const mcpPort = port || configPort || DEFAULT_PORT;

  output.writeln();
  output.writeln(output.bold('Starting RuFlo V3'));
  output.writeln();

  const spinner = output.createSpinner({ text: 'Initializing system...' });

  try {
    // Step 1: Initialize swarm
    spinner.start();
    spinner.setText('Initializing V3 swarm...');

    const swarmResult = await callMCPTool<{
      swarmId: string;
      topology: string;
      initializedAt: string;
      config: Record<string, unknown>;
    }>('swarm_init', {
      topology: finalTopology,
      maxAgents,
      autoScaling: swarmConfig.autoScale !== false,
      v3Mode: true
    });

    spinner.succeed(`Swarm initialized (${finalTopology})`);

    // Step 2: Check the MCP tools. mcp_start starts no server: the tools run
    // in this process, and a standalone server is `mcp start` (a process).
    let mcpResult: Record<string, unknown> | null = null;
    if (autoStartMcp) {
      spinner.setText('Loading MCP tools...');
      spinner.start();

      try {
        mcpResult = await callMCPTool<Record<string, unknown>>('mcp_start', {
          port: mcpPort,
          transport: mcpConfig.transportType || 'stdio',
          tools: mcpConfig.tools || ['agent', 'swarm', 'memory', 'task']
        });

        spinner.succeed('MCP tools available in-process (no server was started)');
        output.writeln(output.dim(`  ${typeof mcpResult?.note === 'string'
          ? mcpResult.note
          : 'For a standalone MCP server run: claude-flow mcp start'}`));
      } catch (error) {
        spinner.fail('MCP tools unavailable');
        output.printWarning(
          error instanceof MCPClientError
            ? error.message
            : String(error)
        );
        // Continue without MCP
      }
    }

    // Step 3: Run health check
    spinner.setText('Running health checks...');
    spinner.start();

    const healthResult = await callMCPTool<{
      status: 'healthy' | 'degraded' | 'unhealthy';
      checks: Array<{ name: string; status: string; message?: string }>;
    }>('swarm_health', {
      swarmId: swarmResult.swarmId
    });

    if (healthResult.status === 'healthy') {
      spinner.succeed('Health checks passed');
    } else {
      spinner.fail(`Health check: ${healthResult.status}`);
    }

    // Success output
    output.writeln();
    output.printSuccess('RuFlo V3 is running!');
    output.writeln();

    // Status display
    output.printBox(
      [
        `Swarm ID:  ${swarmResult.swarmId}`,
        `Topology:  ${finalTopology}`,
        `Max Agents: ${maxAgents}`,
        `MCP Server: ${autoStartMcp ? (mcpResult ? 'none (tools run in-process)' : 'unavailable') : 'disabled'}`,
        `Health:    ${healthResult.status}`
      ].join('\n'),
      'System Status'
    );

    output.writeln();
    output.writeln(output.bold('Quick Commands:'));
    output.printList([
      `${output.highlight('claude-flow status')} - View system status`,
      `${output.highlight('claude-flow agent spawn -t coder')} - Spawn an agent`,
      `${output.highlight('claude-flow swarm status')} - View swarm details`,
      `${output.highlight('claude-flow start stop')} - Stop the swarm`
    ]);

    // `start` does not stay running. --daemon used to write this process's
    // PID over the worker daemon's .claude-flow/daemon.pid and then exit,
    // hiding a running worker daemon from `daemon status` and `daemon stop`.
    if (daemon) {
      output.writeln();
      output.printWarning('--daemon has no effect: start does not keep running in the background.');
      output.writeln(output.dim('  Background workers run in the worker daemon: claude-flow daemon start (or claude-flow start all)'));
    }

    const result = {
      swarmId: swarmResult.swarmId,
      topology: finalTopology,
      maxAgents,
      mcp: mcpResult ? {
        serverStarted: false,
        transport: mcpConfig.transportType || 'stdio',
        ...(typeof mcpResult.note === 'string' ? { note: mcpResult.note } : {}),
      } : null,
      health: healthResult.status,
      daemon: false,
      startedAt: new Date().toISOString()
    };

    if (ctx.flags.format === 'json') {
      output.printJson(result);
    }

    return { success: true, data: result };
  } catch (error) {
    spinner.fail('Startup failed');
    if (error instanceof MCPClientError) {
      output.printError(`Failed to start: ${error.message}`);
    } else {
      output.printError(`Unexpected error: ${String(error)}`);
    }
    return { success: false, exitCode: 1 };
  }
};

// Stop subcommand
const stopCommand: Command = {
  name: 'stop',
  description: 'Stop the RuFlo system',
  options: [
    {
      name: 'force',
      short: 'f',
      description: 'Force stop without graceful shutdown',
      type: 'boolean',
      default: false
    },
    {
      name: 'timeout',
      description: 'Shutdown timeout in seconds',
      type: 'number',
      default: 30
    }
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const force = ctx.flags.force as boolean;
    const timeout = ctx.flags.timeout as number;

    output.writeln();
    output.writeln(output.bold('Stopping RuFlo'));
    output.writeln();

    if (!force && ctx.interactive) {
      const confirmed = await confirm({
        message: 'Are you sure you want to stop RuFlo?',
        default: false
      });

      if (!confirmed) {
        output.printInfo('Operation cancelled');
        return { success: true };
      }
    }

    const spinner = output.createSpinner({ text: 'Stopping system...' });
    spinner.start();

    try {
      // mcp_stop stops nothing for the in-process tools; say what it reports.
      spinner.setText('Stopping MCP server...');
      try {
        const mcp = await callMCPTool<{ stopped?: boolean }>('mcp_stop', { graceful: !force, timeout });
        spinner.succeed(mcp?.stopped ? 'MCP server stopped' : 'No MCP server process to stop (tools run in-process)');
      } catch (error) {
        spinner.fail(`MCP stop failed: ${error instanceof Error ? error.message : String(error)}`);
      }

      // Stop swarm. swarm_shutdown reports failure in its result, not by throwing.
      let swarmError: string | null = null;
      spinner.setText('Stopping swarm...');
      spinner.start();
      try {
        const res = await callMCPTool<{ success?: boolean; swarmId?: string; error?: string }>('swarm_shutdown', {
          graceful: !force,
          timeout,
          saveState: true
        });
        if (res?.success === false) {
          if (/no running swarms/i.test(res.error ?? '')) spinner.succeed('No running swarm to stop');
          else swarmError = res.error ?? 'swarm_shutdown failed';
        } else {
          spinner.succeed(res?.swarmId ? `Swarm ${res.swarmId} stopped` : 'Swarm stopped');
        }
      } catch (error) {
        swarmError = error instanceof Error ? error.message : String(error);
      }
      if (swarmError) spinner.fail(`Swarm not stopped: ${swarmError}`);

      // The worker daemon is not this command's: its .claude-flow/daemon.pid
      // used to be deleted here while the daemon kept running.
      output.writeln(output.dim('  The worker daemon, if running, is left running: stop it with claude-flow daemon stop'));

      output.writeln();
      if (swarmError) {
        output.printError('RuFlo did not stop cleanly');
        return { success: false, exitCode: 1, data: { stopped: false, force, error: swarmError } };
      }
      output.printSuccess('RuFlo stopped');

      return {
        success: true,
        data: { stopped: true, force, stoppedAt: new Date().toISOString() }
      };
    } catch (error) {
      spinner.fail('Stop failed');
      output.printError(`Failed to stop: ${error instanceof Error ? error.message : String(error)}`);
      return { success: false, exitCode: 1 };
    }
  }
};

// Restart subcommand
const restartCommand: Command = {
  name: 'restart',
  description: 'Restart the RuFlo system',
  options: [
    {
      name: 'force',
      short: 'f',
      description: 'Force restart',
      type: 'boolean',
      default: false
    }
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    output.writeln();
    output.writeln(output.bold('Restarting RuFlo'));
    output.writeln();

    // Stop first
    const stopCtx = { ...ctx, flags: { ...ctx.flags } };
    const stopResult = await stopCommand.action!(stopCtx);

    if (stopResult && !stopResult.success) {
      output.printWarning('Stop failed, attempting to start anyway...');
    }

    // Wait briefly
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Start again
    const startResult = await startAction(ctx);

    return {
      success: startResult.success,
      data: {
        restarted: startResult.success,
        restartedAt: new Date().toISOString()
      }
    };
  }
};

/** Project init shared by `start quick` and `start all`: `init --minimal`. Callers check isInitialized() first. */
export async function runMinimalProjectInit(ctx: CommandContext): Promise<CommandResult | void> {
  const { initCommand } = await import('./init.js');
  return initCommand.action!({ ...ctx, flags: { ...ctx.flags, minimal: true } });
}

// Quick start subcommand
const quickCommand: Command = {
  name: 'quick',
  aliases: ['q'],
  description: 'Quick start with default settings',
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    // Initialize if needed
    if (!isInitialized(ctx.cwd)) {
      output.printInfo('Project not initialized, running init first...');
      output.writeln();

      await runMinimalProjectInit(ctx);
      output.writeln();
    }

    // Start with defaults
    return startAction({
      ...ctx,
      flags: { ...ctx.flags, topology: 'mesh' }
    });
  }
};

// Start-all subcommand (#1177); steps live in start-all.ts
const allCommand: Command = {
  name: 'all',
  description: 'Init the project and memory if needed, start the daemon if not running, then start the system',
  action: (ctx: CommandContext): Promise<CommandResult> => runStartAll(ctx),
};

// Main start command
export const startCommand: Command = {
  name: 'start',
  description: 'Start the RuFlo orchestration system',
  subcommands: [stopCommand, restartCommand, quickCommand, allCommand],
  options: [
    {
      name: 'daemon',
      short: 'd',
      description: 'No effect: start does not stay running (background workers: daemon start)',
      type: 'boolean',
      default: false
    },
    {
      name: 'port',
      short: 'p',
      description: `MCP server port (default: mcp.port in config.yaml, else ${DEFAULT_PORT})`,
      type: 'number'
    },
    {
      name: 'topology',
      short: 't',
      description: 'Swarm topology (hierarchical-mesh, mesh, hierarchical, ring, star)',
      type: 'string',
      choices: ['hierarchical-mesh', 'mesh', 'hierarchical', 'ring', 'star']
    },
    {
      name: 'skip-mcp',
      description: 'Skip starting MCP server',
      type: 'boolean',
      default: false
    }
  ],
  examples: [
    { command: 'claude-flow start', description: 'Start with configuration defaults' },
    { command: 'claude-flow start --port 3001', description: 'Start MCP on custom port' },
    { command: 'claude-flow start --topology mesh', description: 'Start with mesh topology' },
    { command: 'claude-flow start --skip-mcp', description: 'Start without MCP server' },
    { command: 'claude-flow start quick', description: 'Quick start with defaults' },
    { command: 'claude-flow start all', description: 'Init project/memory if needed, start the daemon, then start' },
    { command: 'claude-flow start stop', description: 'Stop the swarm' }
  ],
  action: startAction
};

export default startCommand;
