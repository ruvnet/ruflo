// Saved quick commands for a full-access phone's terminal screen: settings.getTerminalQuickCommands
// and settings.updateTerminalQuickCommands. Normalization, limits and the one-mutation update follow
// Orca (src/shared/terminal-quick-commands.ts, terminal-quick-command-prompt-limit.ts,
// rpc-contract/terminal-quick-command-params.ts, rpc/methods/client-ui.ts; MIT, see NOTICE).
//
// The phone rejects the whole list unless every row is already in normalized form (exact keys,
// `action` and `scope` always present), so the host only ever stores and returns normalized rows.
// The list lives in `quick-commands.json` (0600) in the host's state directory; without one (tests)
// it stays in memory.
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RpcError } from './rpc.mjs';

export const MAX_QUICK_COMMANDS = 40;
const MAX_ID = 80; const MAX_LABEL = 80; const MAX_REPO_ID = 200; const MAX_COMMAND = 4000;
// Orca's pre-long-prompt cap: every phone build accepts a list within it.
export const MAX_AGENT_PROMPT = 6000;
const MAX_FILE_BYTES = 1024 * 1024;
/** Agents whose quick command can start with a prompt here (full-methods.mjs agentPromptArg). */
export const PROMPT_AGENTS = new Set(['claude', 'codex']);
const FILE = 'quick-commands.json';

function scopeOf(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.type !== 'repo') return { type: 'global' };
  const repoId = typeof input.repoId === 'string' ? input.repoId.trim() : '';
  return repoId ? { type: 'repo', repoId: repoId.slice(0, MAX_REPO_ID) } : { type: 'global' };
}

/** Orca's normalizeTerminalQuickCommands, with prompt agents limited to the ones this host can start. */
export function normalizeQuickCommands(input) {
  if (!Array.isArray(input)) return [];
  const out = []; const seen = new Set();
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawId = typeof item.id === 'string' ? item.id.trim() : '';
    const hasLabel = typeof item.label === 'string';
    const prompt = item.action === 'agent-prompt';
    if (!hasLabel && typeof item.command !== 'string' && typeof item.prompt !== 'string') continue;
    if (prompt && !PROMPT_AGENTS.has(item.agent)) continue;
    const idBase = rawId || `quick-command-${out.length + 1}`;
    let id = idBase.slice(0, MAX_ID); let suffix = 2;
    while (seen.has(id)) { id = `${idBase.slice(0, MAX_ID - 4)}-${suffix}`; suffix += 1; }
    seen.add(id);
    const base = { id, label: hasLabel ? item.label.trim().slice(0, MAX_LABEL) : '', scope: scopeOf(item.scope) };
    if (prompt) {
      const text = typeof item.prompt === 'string' ? item.prompt.trimEnd() : '';
      if (text.length > MAX_AGENT_PROMPT) continue;
      out.push({ id: base.id, label: base.label, action: 'agent-prompt', agent: item.agent, prompt: text, scope: base.scope });
    } else {
      const command = typeof item.command === 'string' ? item.command.trimEnd().slice(0, MAX_COMMAND) : '';
      out.push({ id: base.id, label: base.label, action: 'terminal-command', command, appendEnter: item.appendEnter !== false, scope: base.scope });
    }
    if (out.length >= MAX_QUICK_COMMANDS) break;
  }
  return out;
}

const UPSERT_KEYS = {
  'terminal-command': new Set(['id', 'label', 'action', 'command', 'appendEnter', 'scope']),
  'agent-prompt': new Set(['id', 'label', 'action', 'agent', 'prompt', 'scope']),
};

/** Validates one upsert item the way Orca's strict update schema does. */
function upsertItem(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
  const action = c.action === 'agent-prompt' ? 'agent-prompt' : 'terminal-command';
  if (c.action !== undefined && c.action !== action) return null;
  if (Object.keys(c).some((k) => !UPSERT_KEYS[action].has(k))) return null;
  if (typeof c.id !== 'string' || c.id.length > MAX_ID || typeof c.label !== 'string' || c.label.length > MAX_LABEL) return null;
  if (action === 'terminal-command' && (typeof c.command !== 'string' || c.command.length > MAX_COMMAND || typeof c.appendEnter !== 'boolean')) return null;
  if (action === 'agent-prompt' && (typeof c.prompt !== 'string' || c.prompt.length > MAX_AGENT_PROMPT || !PROMPT_AGENTS.has(c.agent))) return null;
  if (c.scope !== undefined) {
    const s = c.scope;
    const ok = s && typeof s === 'object' && ((s.type === 'global' && Object.keys(s).length === 1)
      || (s.type === 'repo' && typeof s.repoId === 'string' && s.repoId.length <= MAX_REPO_ID && Object.keys(s).length === 2));
    if (!ok) return null;
  }
  return normalizeQuickCommands([c])[0] ?? null;
}

/** @param {{ stateDir?: string|null }} [o] */
export function createQuickCommands({ stateDir = null } = {}) {
  let list = null;
  const path = stateDir ? join(stateDir, FILE) : null;
  const load = () => {
    if (list) return list;
    list = [];
    if (path) {
      try {
        const text = readFileSync(path, 'utf8');
        if (text.length <= MAX_FILE_BYTES) list = normalizeQuickCommands(JSON.parse(text));
      } catch { /* none saved yet, or unreadable: start empty */ }
    }
    return list;
  };
  const save = (next) => {
    if (path) {
      const tmp = `${path}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
      renameSync(tmp, path);
    }
    list = next;
  };

  return {
    'settings.getTerminalQuickCommands': () => ({ terminalQuickCommands: load() }),
    'settings.updateTerminalQuickCommands': (p) => {
      const m = p?.mutation;
      if (!m || typeof m !== 'object' || Object.keys(p).length !== 1) throw new RpcError('invalid_argument', 'Invalid quick command update');
      const current = load();
      if (m.type === 'delete' && Object.keys(m).length === 2 && typeof m.id === 'string' && m.id && m.id.length <= MAX_ID) {
        save(current.filter((c) => c.id !== m.id));
      } else if (m.type === 'upsert' && Object.keys(m).length === 2) {
        const c = upsertItem(m.command);
        if (!c) throw new RpcError('invalid_argument', 'Quick command cannot be normalized');
        const i = current.findIndex((x) => x.id === c.id);
        if (i === -1 && current.length >= MAX_QUICK_COMMANDS) throw new RpcError('invalid_argument', `At most ${MAX_QUICK_COMMANDS} quick commands`);
        save(i === -1 ? [...current, c] : current.map((x, j) => (j === i ? c : x)));
      } else {
        throw new RpcError('invalid_argument', 'Invalid quick command update');
      }
      return { terminalQuickCommands: load() };
    },
  };
}
