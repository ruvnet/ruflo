// Terminals for full-access phones: real PTYs on this computer, running as the user who started the
// host. Loaded only when the host runs with --full. Each terminal keeps a bounded scrollback so a
// phone that subscribes late, or re-subscribes after a resize, sees what already happened.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';

const SCROLLBACK_BYTES = 512 * 1024;
const MAX_TERMINALS = 32;
const MIN_DIM = 2; const MAX_COLS = 500; const MAX_ROWS = 300;

/** Loads the optional PTY module; a clear error if it is missing (install with --full needs it). */
export async function loadPty() {
  try {
    return await import('@lydell/node-pty');
  } catch {
    throw new Error('full access needs the optional terminal module: run `npm install @lydell/node-pty` next to this package');
  }
}

// Variables that tie a process to the agent session that started this host (Claude Code, Codex,
// ruflo). When an agent starts the host, they leak into every phone terminal: the phone's Claude
// then believes it is a child of that session (shared session id, its message socket and token,
// "transcript saving is off"). User configuration such as ANTHROPIC_* or CLAUDE_CODE_USE_BEDROCK stays.
const SESSION_VARS = new Set([
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_TMPDIR',
  'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_CI',
  'RUFLO_MODS_OWNS', 'RUFLO_HARNESS_LOOP', 'RUFLO_DEV_ACTIVE', 'RUFLO_PHONE_CMD',
]);

/** The environment a phone terminal starts with: this host's, minus the starting session's markers. */
export function terminalEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !SESSION_VARS.has(k)));
}

export function defaultShell() {
  if (process.platform === 'win32') return process.env.COMSPEC || 'cmd.exe';
  const candidates = [process.env.SHELL, userInfo().shell, '/bin/bash', '/bin/sh'];
  return candidates.find((s) => typeof s === 'string' && s.startsWith('/') && existsSync(s)) ?? '/bin/sh';
}

const clampDim = (v, max, fallback) => (Number.isInteger(v) ? Math.min(max, Math.max(MIN_DIM, v)) : fallback);

/**
 * @param {{ pty: { spawn: Function }, log?: (event: string, detail?: object) => void }} deps
 */
export function createTerminalManager({ pty, log = () => {} }) {
  /** @type {Map<string, any>} */
  const terminals = new Map();

  /**
   * Starts a process in a new PTY.
   * @param {{ cwd: string, worktreeId: string, file?: string, args?: string[], title?: string,
   *   cols?: number, rows?: number, launchAgent?: string|null, owner?: string|null, env?: Record<string,string> }} o
   */
  function create(o) {
    if (terminals.size >= MAX_TERMINALS) throw new Error(`too many terminals (${MAX_TERMINALS})`);
    const handle = `term-${randomUUID()}`;
    const cols = clampDim(o.cols, MAX_COLS, 80); const rows = clampDim(o.rows, MAX_ROWS, 24);
    const file = o.file ?? defaultShell();
    const proc = pty.spawn(file, o.args ?? [], {
      name: 'xterm-256color', cols, rows, cwd: o.cwd,
      env: { ...terminalEnv(process.env), TERM: 'xterm-256color', COLORTERM: 'truecolor', ...(o.env ?? {}) },
    });
    const t = {
      handle, worktreeId: o.worktreeId, cwd: o.cwd, title: o.title ?? file.split('/').pop(),
      launchAgent: o.launchAgent ?? null, owner: o.owner ?? null, cols, rows, createdAt: Date.now(),
      chunks: [], bytes: 0, seq: 0, exited: null, listeners: new Set(), proc,
    };
    proc.onData((data) => {
      t.seq += 1;
      t.chunks.push(data); t.bytes += data.length;
      while (t.bytes > SCROLLBACK_BYTES && t.chunks.length > 1) t.bytes -= t.chunks.shift().length;
      for (const fn of t.listeners) fn({ type: 'data', chunk: data, seq: t.seq });
    });
    proc.onExit(({ exitCode, signal }) => {
      t.exited = { exitCode, signal: signal ?? null };
      for (const fn of t.listeners) fn({ type: 'exit', ...t.exited });
      log('terminal-exit', { handle });
    });
    terminals.set(handle, t);
    log('terminal-start', { handle, launchAgent: t.launchAgent });
    return t;
  }

  const get = (handle) => (typeof handle === 'string' ? terminals.get(handle) ?? null : null);

  return {
    create,
    get,
    list: (worktreeId) => [...terminals.values()].filter((t) => !worktreeId || t.worktreeId === worktreeId),
    scrollback: (t) => t.chunks.join(''),
    /** Name of the terminal's foreground process (node-pty reads it from the OS), or null if unknown. */
    foreground(t) {
      if (t.exited) return null;
      try { const p = t.proc.process; return typeof p === 'string' && p ? p.split(/[\\/]/).pop().replace(/^-/, '') : null; } catch { return null; }
    },
    /** Subscribes to output; returns the unsubscribe function. */
    listen(t, fn) { t.listeners.add(fn); return () => t.listeners.delete(fn); },
    write(t, text) {
      if (t.exited) return 0;
      t.proc.write(text);
      return Buffer.byteLength(text);
    },
    resize(t, cols, rows) {
      const c = clampDim(cols, MAX_COLS, t.cols); const r = clampDim(rows, MAX_ROWS, t.rows);
      if (c === t.cols && r === t.rows) return;
      t.cols = c; t.rows = r;
      if (!t.exited) { try { t.proc.resize(c, r); } catch { /* the process may have just exited */ } }
    },
    close(t) {
      terminals.delete(t.handle);
      t.listeners.clear();
      if (!t.exited) { try { t.proc.kill(); } catch { /* already gone */ } }
    },
    closeAll() { for (const t of [...terminals.values()]) this.close(t); },
  };
}
