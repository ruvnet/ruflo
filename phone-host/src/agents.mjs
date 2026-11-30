// Agent command-line tools a full-access phone can open as a tab. Ids and default commands follow
// Orca's TUI agent table (src/shared/tui-agent.ts, tui-agent-config.ts; MIT, see NOTICE). Commands
// are fixed here. Apart from what the phone types into a shell (terminal.send, a quick command's
// `command`), the only phone text in an agent's command line is a quick command's starting prompt
// for Claude or Codex: one argument after the fixed command, passed through the environment and
// never an option (full-methods.mjs agentPromptArg).
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

export const AGENT_COMMANDS = {
  // Codex starts on an "update available" screen when a release is out; choosing update quits it,
  // and what the phone types next lands in the shell. The phone's tab skips that check.
  claude: ['claude'], codex: ['codex', '-c', 'check_for_update_on_startup=false'], copilot: ['copilot'], gemini: ['gemini'], grok: ['grok'],
  openclaude: ['openclaude'], opencode: ['opencode'], aider: ['aider'], goose: ['goose'], amp: ['amp'],
  kilo: ['kilo'], kiro: ['kiro-cli', 'chat', '--tui'], crush: ['crush'], aug: ['auggie'], cline: ['cline'],
  codebuff: ['codebuff'], continue: ['cn'], cursor: ['cursor-agent'], droid: ['droid'], kimi: ['kimi'],
  'mistral-vibe': ['vibe'], 'qwen-code': ['qwen'], qoder: ['qodercli'], antigravity: ['agy'],
  devin: ['devin'], pi: ['pi'], omp: ['omp'], hermes: ['hermes', '--tui'], openclaw: ['openclaw'],
  'command-code': ['command-code', '--trust'], rovo: ['acli', 'rovodev', 'run'],
};

export const AGENT_TITLES = { claude: 'Claude Code', codex: 'Codex', copilot: 'GitHub Copilot', gemini: 'Gemini' };

function onPath(bin, pathVar = process.env.PATH ?? '') {
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try { accessSync(join(dir, bin + ext), constants.X_OK); return true; } catch { /* keep looking */ }
    }
  }
  return false;
}

/** Ids whose command is installed on this computer, in the table's order. */
export function detectAgents(pathVar) {
  return Object.keys(AGENT_COMMANDS).filter((id) => onPath(AGENT_COMMANDS[id][0], pathVar));
}

/** The fixed command line for a known agent id, or null. */
export function agentCommand(id) {
  return typeof id === 'string' && Object.hasOwn(AGENT_COMMANDS, id) ? AGENT_COMMANDS[id] : null;
}

/** Quotes one argument for a POSIX shell (used only for the fixed table entries above). */
export const shellQuote = (s) => (/^[A-Za-z0-9._\/-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
