/**
 * `ruflo init --commandcode`: the files it writes for Command Code, the merge
 * behavior against existing project files, the hook commands driven with
 * Command Code's event shapes, and the Command Code spawn plan on the team bus.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  COMMANDCODE_SKILLS,
  commandCodeHookCommand,
  executeCommandCodeInit,
  mergeCommandCodeMcp,
  mergeCommandCodeSettings,
} from '../src/init/commandcode-generator.js';
import { rufloMcpLaunch } from '../src/init/host-mcp-launch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const recorder = path.join(repoRoot, 'plugins/ruflo-core/scripts/fixtures/hook-cli-recorder.cjs');

const launch = {
  command: 'npx',
  args: ['-y', 'ruflo@9.9.9', 'mcp', 'start'],
  source: 'published' as const,
  version: '9.9.9',
};

let dir: string;
let home: string;
beforeEach(() => {
  // realpath: macOS tmpdir is /var/… but process.cwd() reports /private/var/…
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ruflo-cc-init-')));
  home = realpathSync(mkdtempSync(path.join(tmpdir(), 'ruflo-cc-home-')));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf-8'));

interface TeamBusModule {
  createTeam(root: string, opts: Record<string, unknown>): Promise<{ team: { host: string } }>;
  setPlan(root: string, opts: Record<string, unknown>): Record<string, unknown>;
  spawnMember(root: string, opts: Record<string, unknown>): Promise<{
    spawnPlan: {
      host: {
        commandcode: { args: Record<string, unknown> };
        grok?: Record<string, unknown>;
      };
    };
  }>;
  sendMessage(root: string, opts: Record<string, unknown>): Record<string, unknown>;
  readInbox(root: string, opts: Record<string, unknown>): { messages: unknown[] };
  onStop(root: string, opts: Record<string, unknown>): Promise<{ advanced: boolean; assign: { agent?: string } }>;
}

let busPromise: Promise<TeamBusModule> | null = null;
function loadTeamBus(): Promise<TeamBusModule> {
  if (!busPromise) {
    const file = path.join(here, '../templates/grok/scripts/grok-team-bus.mjs');
    busPromise = import(pathToFileURL(file).href) as Promise<TeamBusModule>;
  }
  return busPromise;
}

/** Run one generated hook command the way Command Code does: through the shell, event on stdin. */
function runHook(command: string, event: unknown, cwd: string, debug = true) {
  const dedup = mkdtempSync(path.join(tmpdir(), 'ruflo-cc-dedup-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COMMANDCODE_PROJECT_DIR: dir,
    COMMANDCODE_SESSION_ID: 'cc-sess-1',
    COMMANDCODE_HOOK_EVENT: String((event as { hook_event_name?: string }).hook_event_name ?? ''),
    RUFLO_HOOK_CLI_OVERRIDE: `"${process.execPath}" "${recorder}"`,
    RUFLO_HOOK_DEBUG_STDOUT: debug ? '1' : undefined,
    RUFLO_HOOK_RECORD_ARGS: '1',
    RUFLO_HOOK_RECORD_CWD: '1',
    RUFLO_HOOK_SKIP_NPX: '1',
    RUFLO_HOOK_DEDUP_DIR: dedup,
  };
  for (const k of ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PROJECT_DIR', 'PLUGIN_ROOT', 'PLUGIN_DATA', 'RUFLO_MODS_OWNS']) delete env[k];
  if (!debug) delete env.RUFLO_HOOK_DEBUG_STDOUT;
  const r = spawnSync(command, { shell: true, cwd, input: JSON.stringify(event), encoding: 'utf-8', env, timeout: 30_000 });
  rmSync(dedup, { recursive: true, force: true });
  return r;
}

const ccBase = () => ({
  session_id: 'cc-sess-1',
  transcript_path: '/tmp/transcript.jsonl',
  cwd: dir,
  permission_mode: 'auto-accept',
});

describe('init --commandcode writes the Command Code surface', () => {
  it('writes MCP config, settings hooks, shim, agents, skills, rules, memory import, scripts and docs', () => {
    const r = executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    expect(r.success, r.errors.join('\n')).toBe(true);
    expect(r.mcp).toEqual(launch);

    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(true);
    expect(existsSync(path.join(dir, '.commandcode/settings.json'))).toBe(true);
    expect(existsSync(path.join(dir, '.commandcode/ruflo/ruflo-hook.cjs'))).toBe(true);
    expect(existsSync(path.join(dir, '.commandcode/ruflo-rules.md'))).toBe(true);
    expect(existsSync(path.join(dir, '.commandcode/AGENTS.md'))).toBe(true);
    expect(existsSync(path.join(dir, 'scripts/grok-team-bus.mjs'))).toBe(true);
    expect(existsSync(path.join(dir, 'scripts/grok-team-store.mjs'))).toBe(true);
    expect(existsSync(path.join(dir, 'docs/commandcode/README.md'))).toBe(true);

    const mcp = readJson(path.join(dir, '.mcp.json'));
    expect(mcp.mcpServers.ruflo).toEqual({
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', 'ruflo@9.9.9', 'mcp', 'start'],
      env: { CLAUDE_FLOW_MCP_TRANSPORT: 'stdio' },
    });

    const settings = readJson(path.join(dir, '.commandcode/settings.json'));
    expect(Object.keys(settings.hooks).sort()).toEqual(['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop']);
    expect(settings.hooks.PreToolUse.map((d: { matcher: string }) => d.matcher)).toEqual(['shell', 'write|edit']);
    expect(settings.hooks.PostToolUse.map((d: { matcher: string }) => d.matcher)).toEqual(['shell', 'write|edit']);
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain("'modify-bash'");
    expect(settings.hooks.PreToolUse[1].hooks[0].command).toContain("'modify-file'");
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toContain("'post-command'");
    expect(settings.hooks.PostToolUse[1].hooks[0].command).toContain("'post-edit'");
    expect(settings.hooks.Stop[0].matcher).toBeUndefined();
    expect(settings.hooks.Stop[0].hooks[0].command).toContain("'session-end'");
    expect(settings.hooks.Stop[0].hooks[0].command).toContain("'--export-metrics'");
    expect(settings.hooks.SessionStart[0].matcher).toBeUndefined();
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain("'session-restore'");

    const shim = readFileSync(path.join(dir, '.commandcode/ruflo/ruflo-hook.cjs'), 'utf-8');
    const plugin = readFileSync(path.join(repoRoot, 'plugins/ruflo-core/scripts/ruflo-hook.cjs'), 'utf-8');
    expect(shim).toBe(plugin);

    const rules = readFileSync(path.join(dir, '.commandcode/ruflo-rules.md'), 'utf-8');
    expect(rules).toContain('npx -y ruflo@9.9.9 mcp start');
    expect(rules).toContain('node scripts/grok-team-bus.mjs');

    const memory = readFileSync(path.join(dir, '.commandcode/AGENTS.md'), 'utf-8');
    expect(memory).toContain('@.commandcode/ruflo-rules.md');
  });

  it('writes valid Command Code agents and skills', () => {
    executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    const allowedFrontmatterKeys = new Set([
      'name', 'description', 'tools', 'disallowedTools', 'model', 'reasoningEffort',
      'maxTurns', 'permissionMode', 'background', 'showOutput',
    ]);
    for (const name of ['ruflo-architect', 'ruflo-coder', 'ruflo-tester', 'ruflo-reviewer']) {
      const text = readFileSync(path.join(dir, '.commandcode/agents', `${name}.md`), 'utf-8');
      const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
      expect(fm, `${name} frontmatter`).toBeTruthy();
      expect(fm![1]).toMatch(new RegExp(`^name: ${name}$`, 'm'));
      for (const line of fm![1].split('\n')) {
        const key = /^([A-Za-z]+):/.exec(line)?.[1];
        if (key) expect(allowedFrontmatterKeys.has(key), `${name} key ${key}`).toBe(true);
      }
      if (name === 'ruflo-architect' || name === 'ruflo-reviewer') {
        expect(fm![1]).toMatch(/^disallowedTools: write_file, edit_file$/m);
      }
    }
    for (const name of COMMANDCODE_SKILLS) {
      const text = readFileSync(path.join(dir, '.commandcode/skills', name, 'SKILL.md'), 'utf-8');
      expect(text).toMatch(new RegExp(`^---\\nname: ${name}\\n`));
      expect(text).toMatch(/\ndescription: /);
    }
  });

  it('merges existing settings and MCP config, replacing only Ruflo-owned entries', () => {
    writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({
      mcpServers: { mine: { transport: 'stdio', command: 'mine', args: [] } },
      customTopLevel: true,
    }));
    mkdirSync(path.join(dir, '.commandcode'), { recursive: true });
    writeFileSync(path.join(dir, '.commandcode/settings.json'), JSON.stringify({
      permissions: { allow: ['shell_command'] },
      hooks: {
        PreToolUse: [
          { matcher: 'shell', hooks: [{ type: 'command', command: './mine.sh' }] },
          { matcher: 'shell', hooks: [
            { type: 'command', command: './keep-me.sh' },
            { type: 'command', command: 'node old/ruflo-hook.cjs modify-file' },
          ] },
        ],
        CustomEvent: [{ hooks: [{ type: 'command', command: './custom.sh' }] }],
      },
    }));

    const r = executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    expect(r.success, r.errors.join('\n')).toBe(true);

    const mcp = readJson(path.join(dir, '.mcp.json'));
    expect(mcp.customTopLevel).toBe(true);
    expect(mcp.mcpServers.mine).toEqual({ transport: 'stdio', command: 'mine', args: [] });
    expect(mcp.mcpServers.ruflo.command).toBe('npx');

    const settings = readJson(path.join(dir, '.commandcode/settings.json'));
    expect(settings.permissions).toEqual({ allow: ['shell_command'] });
    expect(settings.hooks.CustomEvent).toEqual([{ hooks: [{ type: 'command', command: './custom.sh' }] }]);

    const rufloEntries = (defs: Array<{ hooks?: Array<{ command?: string }> }>) =>
      defs.flatMap((d) => d.hooks || []).filter((h) => typeof h.command === 'string' && h.command.includes('ruflo-hook.cjs'));
    expect(rufloEntries(settings.hooks.PreToolUse)).toHaveLength(2);
    const allPreCommands = settings.hooks.PreToolUse.flatMap((d: { hooks: Array<{ command: string }> }) => d.hooks.map((h) => h.command));
    expect(allPreCommands).toContain('./mine.sh');
    expect(allPreCommands).toContain('./keep-me.sh');
    expect(allPreCommands).not.toContain('node old/ruflo-hook.cjs modify-file');

    // Re-running is idempotent: nothing new is written and the content is stable.
    const beforeSettings = readFileSync(path.join(dir, '.commandcode/settings.json'), 'utf-8');
    const beforeMcp = readFileSync(path.join(dir, '.mcp.json'), 'utf-8');
    const again = executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    expect(again.success, again.errors.join('\n')).toBe(true);
    expect(again.filesCreated).toHaveLength(0);
    expect(again.filesSkipped.length).toBeGreaterThan(0);
    expect(readFileSync(path.join(dir, '.commandcode/settings.json'), 'utf-8')).toBe(beforeSettings);
    expect(readFileSync(path.join(dir, '.mcp.json'), 'utf-8')).toBe(beforeMcp);
  });

  it('keeps an existing root AGENTS.md and appends the import to it', () => {
    writeFileSync(path.join(dir, 'AGENTS.md'), '# Project rules\n\nBe nice.\n');
    const r = executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    expect(r.success).toBe(true);
    expect(existsSync(path.join(dir, '.commandcode/AGENTS.md'))).toBe(false);
    const memory = readFileSync(path.join(dir, 'AGENTS.md'), 'utf-8');
    expect(memory).toContain('Be nice.');
    expect(memory).toContain('@.commandcode/ruflo-rules.md');
    expect(memory.match(/@\.commandcode\/ruflo-rules\.md/g)).toHaveLength(1);
  });

  it('fails on malformed JSON without writing anything', () => {
    mkdirSync(path.join(dir, '.commandcode'), { recursive: true });
    writeFileSync(path.join(dir, '.commandcode/settings.json'), '[');
    const badSettings = executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    expect(badSettings.success).toBe(false);
    expect(badSettings.errors.join('\n')).toMatch(/settings\.json is not valid JSON/);
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
    expect(existsSync(path.join(dir, '.commandcode/ruflo'))).toBe(false);
    expect(readFileSync(path.join(dir, '.commandcode/settings.json'), 'utf-8')).toBe('[');

    rmSync(path.join(dir, '.commandcode'), { recursive: true, force: true });
    writeFileSync(path.join(dir, '.mcp.json'), '{');
    const badMcp = executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    expect(badMcp.success).toBe(false);
    expect(badMcp.errors.join('\n')).toMatch(/\.mcp\.json is not valid JSON/);
    expect(existsSync(path.join(dir, '.commandcode'))).toBe(false);
    expect(readFileSync(path.join(dir, '.mcp.json'), 'utf-8')).toBe('{');

    expect(() => mergeCommandCodeSettings('[1,2]', {})).toThrow();
    expect(() => mergeCommandCodeMcp('{"mcpServers": []}', launch)).toThrow();
  });

  it('keeps edited agents, skills and rules unless --force', () => {
    executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    const agent = path.join(dir, '.commandcode/agents/ruflo-coder.md');
    const skill = path.join(dir, '.commandcode/skills/agent-teams-commandcode/SKILL.md');
    const rules = path.join(dir, '.commandcode/ruflo-rules.md');
    for (const f of [agent, skill, rules]) writeFileSync(f, 'mine');

    const r = executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    expect(r.filesSkipped.some((f) => f === agent || f === skill || f === rules)).toBe(true);
    for (const f of [agent, skill, rules]) expect(readFileSync(f, 'utf-8')).toBe('mine');

    executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch, force: true });
    for (const f of [agent, skill, rules]) expect(readFileSync(f, 'utf-8')).not.toBe('mine');
  });

  it('dry run writes nothing', () => {
    const r = executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch, dryRun: true });
    expect(r.success, r.errors.join('\n')).toBe(true);
    expect(r.filesCreated.length).toBeGreaterThan(0);
    expect(existsSync(path.join(dir, '.commandcode'))).toBe(false);
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
    expect(existsSync(path.join(dir, 'scripts'))).toBe(false);
    expect(existsSync(path.join(dir, 'docs'))).toBe(false);
  });

  it('rejects hook subcommands or arguments that could break out of the command string', () => {
    expect(() => commandCodeHookCommand("x';process.exit(1);'")).toThrow();
    expect(() => commandCodeHookCommand('session-end', ['a"b'])).toThrow();
  });
});

describe('init --commandcode --commandcode-user writes the user-level surface', () => {
  it('writes ~/.commandcode files, merges existing config/memory, and uses the absolute shim path', () => {
    mkdirSync(path.join(home, '.commandcode'), { recursive: true });
    writeFileSync(path.join(home, '.commandcode/AGENTS.md'), '# My prefs\n');
    writeFileSync(path.join(home, '.commandcode/settings.json'), JSON.stringify({ permissions: { allow: ['x'] } }));
    writeFileSync(path.join(home, '.commandcode/mcp.json'), JSON.stringify({
      mcpServers: { mine: { transport: 'stdio', command: 'mine', args: [] } },
    }));

    const r = executeCommandCodeInit({ targetDir: home, homeDir: home, userLevel: true, mcpLaunch: launch });
    expect(r.success, r.errors.join('\n')).toBe(true);
    expect(r.userLevel).toBe(true);
    expect(r.hooksFile).toBe(path.join(home, '.commandcode/settings.json'));
    expect(r.mcpFile).toBe(path.join(home, '.commandcode/mcp.json'));

    const cc = path.join(home, '.commandcode');
    expect(existsSync(path.join(cc, 'ruflo/ruflo-hook.cjs'))).toBe(true);
    expect(existsSync(path.join(cc, 'agents/ruflo-architect.md'))).toBe(true);
    expect(existsSync(path.join(cc, 'skills/agent-teams-commandcode/SKILL.md'))).toBe(true);
    expect(existsSync(path.join(cc, 'ruflo-rules.md'))).toBe(true);
    expect(existsSync(path.join(cc, 'ruflo/scripts/grok-team-bus.mjs'))).toBe(true);
    expect(existsSync(path.join(cc, 'ruflo/docs/README.md'))).toBe(true);
    expect(existsSync(path.join(cc, '.commandcode'))).toBe(false);

    const settings = readJson(path.join(cc, 'settings.json'));
    expect(settings.permissions).toEqual({ allow: ['x'] });
    const shimPath = path.join(cc, 'ruflo/ruflo-hook.cjs');
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain(shimPath);
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain('modify-bash');

    const mcp = readJson(path.join(cc, 'mcp.json'));
    expect(mcp.mcpServers.mine.command).toBe('mine');
    expect(mcp.mcpServers.ruflo.args).toEqual(['-y', 'ruflo@9.9.9', 'mcp', 'start']);

    const memory = readFileSync(path.join(cc, 'AGENTS.md'), 'utf-8');
    expect(memory).toContain('# My prefs');
    expect(memory).toContain('@~/.commandcode/ruflo-rules.md');
    const rules = readFileSync(path.join(cc, 'ruflo-rules.md'), 'utf-8');
    expect(rules).toContain(path.join(cc, 'ruflo/scripts/grok-team-bus.mjs'));
  });
});

describe('the written hooks run against Command Code events', () => {
  it('post-edit records the written file from the project directory', () => {
    executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    const settings = readJson(path.join(dir, '.commandcode/settings.json'));
    const file = path.join(dir, 'b.txt');
    const r = runHook(settings.hooks.PostToolUse[1].hooks[0].command, {
      ...ccBase(), hook_event_name: 'PostToolUse', tool_use_id: 't1',
      tool_name: 'edit_file', tool_display_name: 'EDIT',
      tool_input: { file_path: file, old_value: 'a', new_value: 'b' },
      tool_response: 'Updated b.txt',
    }, dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(JSON.stringify(['hooks', 'post-edit', '-f', file, '-s', 'true']));
    expect(r.stdout).toContain(`cwd=${dir}`);
  });

  it('post-command records the command and exit code 0 (string tool_response is success)', () => {
    executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    const settings = readJson(path.join(dir, '.commandcode/settings.json'));
    const r = runHook(settings.hooks.PostToolUse[0].hooks[0].command, {
      ...ccBase(), hook_event_name: 'PostToolUse', tool_use_id: 't2',
      tool_name: 'shell_command', tool_display_name: 'SHELL',
      tool_input: { command: 'npm test' },
      tool_response: 'all tests passed\n',
    }, dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(JSON.stringify(['hooks', 'post-command', '-c', 'npm test', '-s', 'true', '-e', '0']));
  });

  it('PreToolUse prints nothing (Command Code reads empty stdout as allow)', () => {
    executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    const settings = readJson(path.join(dir, '.commandcode/settings.json'));
    const r = runHook(settings.hooks.PreToolUse[0].hooks[0].command, {
      ...ccBase(), hook_event_name: 'PreToolUse', tool_use_id: 't3',
      tool_name: 'shell_command', tool_display_name: 'SHELL',
      tool_input: { command: 'ls' },
    }, dir, false);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('PreToolUse with debug output still never emits the Cursor permission verdict', () => {
    executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    const settings = readJson(path.join(dir, '.commandcode/settings.json'));
    const r = runHook(settings.hooks.PreToolUse[0].hooks[0].command, {
      ...ccBase(), hook_event_name: 'PreToolUse', tool_use_id: 't4',
      tool_name: 'shell_command', tool_display_name: 'SHELL',
      tool_input: { command: 'ls' },
    }, dir, true);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('hook-telemetry:modify-bash');
    expect(r.stdout).not.toContain('{"permission":"allow"}');
  });

  it('Stop forwards session-end flags and SessionStart forwards session-restore', () => {
    executeCommandCodeInit({ targetDir: dir, mcpLaunch: launch });
    const settings = readJson(path.join(dir, '.commandcode/settings.json'));
    const stop = runHook(settings.hooks.Stop[0].hooks[0].command, { ...ccBase(), hook_event_name: 'Stop' }, dir);
    expect(stop.status).toBe(0);
    expect(stop.stdout).toContain('hook-telemetry:session-end');
    const start = runHook(settings.hooks.SessionStart[0].hooks[0].command, {
      ...ccBase(), hook_event_name: 'SessionStart', source: 'startup',
    }, dir);
    expect(start.status).toBe(0);
    expect(start.stdout).toContain('hook-telemetry:session-restore');
  });

  it('a missing shim exits 0 instead of failing the tool call', () => {
    const outside = path.join(dir, 'sub');
    mkdirSync(outside, { recursive: true });
    const r = spawnSync(commandCodeHookCommand('post-command'), {
      shell: true, cwd: outside, input: '{}', encoding: 'utf-8',
      env: { ...process.env, COMMANDCODE_PROJECT_DIR: dir },
    });
    expect(r.status).toBe(0);
  });
});

describe('Android/Termux fallbacks', () => {
  it('uses node with the installed CLI entry instead of npx for MCP', () => {
    const root = path.join(dir, 'node_modules', '@claude-flow', 'cli');
    mkdirSync(path.join(root, 'bin'), { recursive: true });
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }));
    writeFileSync(path.join(root, 'bin', 'cli.js'), '// cli\n');
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'android', configurable: true });
    try {
      const launch = rufloMcpLaunch(root);
      expect(launch.source).toBe('published');
      expect(launch.version).toBe('1.2.3');
      expect(launch.command).toBe(process.execPath);
      expect(launch.args).toEqual([path.join(root, 'bin', 'cli.js'), 'mcp', 'start']);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  });

  it('launches JS bin shims through node on Android', () => {
    interface ShimHelpers {
      resolveInvocation(bin: string, args: string[], opts?: Record<string, unknown>): unknown;
    }
    const require = createRequire(import.meta.url);
    const shimPath = path.join(repoRoot, 'plugins/ruflo-core/scripts/ruflo-hook.cjs');
    const prev = process.env.RUFLO_HOOK_UNIT_TEST;
    process.env.RUFLO_HOOK_UNIT_TEST = '1';
    delete require.cache[shimPath];
    let shim: ShimHelpers;
    try {
      shim = require(shimPath) as ShimHelpers;
    } finally {
      if (prev === undefined) delete process.env.RUFLO_HOOK_UNIT_TEST;
      else process.env.RUFLO_HOOK_UNIT_TEST = prev;
      delete require.cache[shimPath];
    }
    const binDir = path.join(dir, 'fakebin');
    mkdirSync(binDir, { recursive: true });
    const fake = path.join(binDir, 'ruflo');
    writeFileSync(fake, '#!/usr/bin/env node\nconsole.log(1)\n');
    chmodSync(fake, 0o755);
    const invocation = shim.resolveInvocation('ruflo', ['hooks', 'post-edit'], {
      env: { ...process.env, PATH: binDir },
      platform: 'android',
    });
    expect(invocation).toEqual({ command: process.execPath, args: [realpathSync(fake), 'hooks', 'post-edit'] });
  });
});

describe('the team bus spawn plan for Command Code', () => {
  it('returns host.commandcode args with the custom subagent type and background flag', async () => {
    const bus = await loadTeamBus();
    const created = await bus.createTeam(dir, { name: 'feature-x', host: 'commandcode', maxAgents: 4 });
    expect(created.team.host).toBe('commandcode');
    bus.setPlan(dir, { team: 'feature-x', steps: ['architect', 'developer'] });

    const architect = await bus.spawnMember(dir, {
      team: 'feature-x', agent: 'architect', role: 'architect', prompt: 'Design it', next: ['developer'],
    });
    const archPlan = architect.spawnPlan.host.commandcode.args;
    expect(archPlan.subagent_type).toBe('ruflo-architect');
    expect(archPlan.run_in_background).toBe(true);
    expect(archPlan.description).toBe('architect:architect@feature-x');
    expect(String(archPlan.prompt)).toContain('Command Code runs you as a subagent');
    expect(architect.spawnPlan.host.grok).toBeTruthy();

    const coder = await bus.spawnMember(dir, {
      team: 'feature-x', agent: 'developer', role: 'developer', prompt: 'Implement it',
    });
    expect(coder.spawnPlan.host.commandcode.args.subagent_type).toBe('ruflo-coder');
    expect(String(coder.spawnPlan.host.commandcode.args.prompt)).toContain('enter_worktree');

    bus.sendMessage(dir, { team: 'feature-x', to: 'architect', from: 'lead', message: 'start' });
    expect(bus.readInbox(dir, { team: 'feature-x', agent: 'architect' }).messages).toHaveLength(1);

    const stopped = await bus.onStop(dir, { team: 'feature-x', agent: 'architect' });
    expect(stopped.advanced).toBe(true);
    expect(stopped.assign.agent).toBe('developer');
  });
});
