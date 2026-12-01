// The methods a full-access phone may call: workspace tabs, live terminals and agent tabs. Shapes
// follow Orca's phone contract (src/shared/runtime-session-contracts.ts,
// runtime-mobile-session-tab-contracts.ts, rpc-contract/*; MIT, see NOTICE).
//
// Only shared workspaces can be opened: every worktree selector is resolved against the project
// catalog. That decides where a terminal starts. It is not a sandbox: a shell can go anywhere the
// user can.
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { AGENT_TITLES, agentCommand, detectAgents, shellQuote } from './agents.mjs';
import { createChatMethods } from './chat-methods.mjs';
import { claudeFolderTrusted, createChatSessions } from './chat-sessions.mjs';
import { initialTabStatus, nextTabStatus, statusFields, watchChatStatus } from './chat-status.mjs';
import { createFilesMethods } from './files-methods.mjs';
import { createQuickCommands } from './quick-commands.mjs';
import { RpcError, STREAMING } from './rpc.mjs';
import { defaultShell } from './terminals.mjs';

const MAX_SEND_CHARS = 32 * 1024;

/** Orca's submit delay: a 500 ms settle plus paste ingest time (4096 bytes/ms, 64 on Windows ConPTY). */
export function submitDelayMs(text, platform = process.platform) {
  const bytes = Buffer.byteLength(text, 'utf8') + 12; // + bracketed-paste markers, as Orca counts them
  return 500 + Math.ceil(bytes / (platform === 'win32' ? 64 : 4096));
}
const MUTATION_MEMORY = 256;
const MAX_TITLE = 200;
const FOREGROUND_CHECK_MS = 2000;
/** How long a Claude tab in an untrusted folder is watched for trust before the phone is left on the terminal. */
const TRUST_WATCH_MS = 30 * 60_000;
// A quick command's starting prompt for Claude or Codex, one argument after the fixed command
// (Orca's 'argv' prompt injection, src/shared/tui-agent-startup.ts). The prompt is never typed: it
// rides in the terminal's environment and the typed line ends in "$RUFLO_PHONE_AGENT_PROMPT", so the
// shell never parses it, and a long prompt cannot overrun the tty's ~4 KB line limit (which would
// leave the shell waiting for a closing quote). Control characters other than newline are dropped.
export const AGENT_PROMPT_ENV = 'RUFLO_PHONE_AGENT_PROMPT';
const PROMPT_ARGV_AGENTS = new Set(['claude', 'codex']);
const MAX_AGENT_PROMPT = 6000;
export function agentPromptArg(agent, value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > MAX_AGENT_PROMPT) throw new RpcError('invalid_argument', 'Invalid agent prompt');
  if (!PROMPT_ARGV_AGENTS.has(agent)) throw new RpcError('invalid_argument', 'This agent cannot start with a prompt');
  // eslint-disable-next-line no-control-regex
  const p = value.replace(/\t/g, ' ').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '').trim();
  if (!p) return null;
  return p.startsWith('-') ? ` ${p}` : p; // never an option
}
/** Not an RPC method (symbol keys never match a method name): used by the host to close a revoked phone's terminals. */
export const CLOSE_REVOKED = Symbol('closeRevoked');

/**
 * @param {{ terminals: ReturnType<typeof import('./terminals.mjs').createTerminalManager>,
 *   projects: { find: (selector: string) => Promise<any> }, log?: Function, detect?: () => string[],
 *   chatSessions?: ReturnType<typeof createChatSessions>, chatPollMs?: number, stateDir?: string|null }} deps
 *   chatSessions: where Claude/Codex transcripts are looked for (tests pass their own roots).
 *   stateDir: where quick commands are saved; without one they live in memory.
 */
export function createFullMethods({ terminals, projects, log = () => {}, detect = detectAgents, chatSessions = createChatSessions(), chatPollMs, stateDir = null,
  claudeTrust = (cwd) => claudeFolderTrusted(cwd), trustPollMs = 1500 }) {
  const publicationEpoch = `ruflo-phone:${randomUUID()}`;
  let snapshotVersion = 0;
  /** worktreeId -> { tabs: Tab[], activeTabId: string|null } (tab = { tabId, leafId, handle, title, launchAgent }) */
  const sessions = new Map();
  /** worktreeId -> Set<(frame) => void> */
  const tabSubscribers = new Map();
  /** clientMutationId -> createTerminal result, so a retried create never spawns twice. */
  const mutations = new Map();
  /** handle -> tail of that terminal's send queue */
  const sendQueues = new Map();

  const sessionOf = (worktreeId) => {
    let s = sessions.get(worktreeId);
    if (!s) { s = { tabs: [], activeTabId: null }; sessions.set(worktreeId, s); }
    return s;
  };
  const surfaceId = (t) => `${t.tabId}::${t.leafId}`;

  /**
   * Orca's AgentStatusEntry (src/shared/agent-status-types.ts) for a Claude/Codex tab. The phone's
   * chat view needs `agentType` and `providerSession`; `state` comes from the transcript's turn
   * lifecycle (chat-status.mjs): `working` shows the chat's Stop button, `done` settles it.
   */
  function agentStatus(t, worktreeId) {
    return {
      ...statusFields(t.chat.status),
      agentType: t.chat.agent, paneKey: `${t.tabId}:${t.leafId}`, terminalHandle: t.handle, tabId: t.tabId, worktreeId,
      // Held back until the agent is past its first-run prompt (see revealWhenTrusted).
      ...(t.chat.sessionId && t.chat.shown !== false ? { providerSession: { key: 'session_id', id: t.chat.sessionId, transcriptPath: t.chat.transcriptPath } } : {}),
    };
  }

  function snapshot(worktreeId) {
    const s = sessionOf(worktreeId);
    const active = s.tabs.find((t) => t.tabId === s.activeTabId) ?? s.tabs[s.tabs.length - 1] ?? null;
    const order = s.tabs.map((t) => t.tabId);
    return {
      worktree: worktreeId, publicationEpoch, snapshotVersion,
      activeGroupId: s.tabs.length ? 'g1' : null,
      activeTabId: active ? surfaceId(active) : null,
      activeTabType: active ? 'terminal' : null,
      tabGroups: s.tabs.length ? [{ id: 'g1', activeTabId: active.tabId, tabOrder: order, recentTabIds: order }] : [],
      tabs: s.tabs.map((t) => ({
        type: 'terminal', id: surfaceId(t), parentTabId: t.tabId, leafId: t.leafId, title: t.title,
        status: 'ready', terminal: t.handle, isActive: t === active,
        ...(t.launchAgent ? { launchAgent: t.launchAgent } : {}),
        ...(t.chat ? { agentStatus: agentStatus(t, worktreeId) } : {}),
      })),
    };
  }

  function publish(worktreeId) {
    snapshotVersion += 1;
    const snap = snapshot(worktreeId);
    for (const fn of tabSubscribers.get(worktreeId) ?? []) fn({ type: 'updated', ...snap });
  }

  async function worktreeOf(params) {
    const row = await projects.find(params?.worktree ?? params?.worktreeId);
    if (!row) throw new RpcError('worktree_not_found', 'That workspace is not shared with this phone');
    return row;
  }

  function terminalOf(params) {
    const t = terminals.get(params?.terminal);
    if (!t) throw new RpcError('terminal_handle_stale', 'That terminal has closed');
    return t;
  }

  function removeTab(worktreeId, handle) {
    const s = sessions.get(worktreeId);
    if (!s) return;
    const before = s.tabs.length;
    for (const t of s.tabs) if (t.handle === handle) t.chat?.stopStatus?.();
    s.tabs = s.tabs.filter((t) => t.handle !== handle);
    if (s.tabs.length !== before) {
      if (!s.tabs.some((t) => t.tabId === s.activeTabId)) s.activeTabId = s.tabs[s.tabs.length - 1]?.tabId ?? null;
      publish(worktreeId);
    }
  }

  /** Whether the tab's agent (not the shell it was typed into) is the terminal's foreground process. */
  function agentRunning(tab) {
    const t = terminals.get(tab.handle);
    if (!t || t.exited) return false;
    const fg = terminals.foreground(t);
    return !fg || fg !== tab.shellName;
  }

  function applyStatus(tab, worktreeId) {
    const next = nextTabStatus(tab.chat.status, tab.chat.folded, agentRunning(tab));
    if (next === tab.chat.status) return;
    tab.chat.status = next;
    if (sessionOf(worktreeId).tabs.includes(tab)) publish(worktreeId);
  }

  /** Follows the session's transcript, so the tab row reports working / done (chat-status.mjs). */
  function followStatus(tab, worktreeId, session) {
    tab.chat.stopStatus?.();
    tab.chat.folded = { state: 'done', interrupted: false, model: null, prompt: '', turnStartedAt: null };
    tab.chat.stopStatus = watchChatStatus({
      agent: session.agent, resolveFile: () => chatSessions.resolveFile(session), pollMs: chatPollMs ?? 750,
      onChange: (folded) => { tab.chat.folded = folded; applyStatus(tab, worktreeId); },
    });
  }

  /**
   * The phone opens an agent tab in its chat view once the tab reports a session, and Claude is
   * given its session id at launch. In a folder Claude does not trust yet, its first-run trust
   * prompt is in the terminal, and the chat view would hide it. So the session is reported only
   * once Claude trusts the folder, or has written its transcript (it is past the prompt then).
   */
  function revealWhenTrusted(tab, row, t) {
    const started = Date.now();
    let timer = null;
    const check = async () => {
      timer = null;
      if (terminals.get(t.handle) !== t || tab.chat.shown !== false) return;
      let ready = await claudeTrust(row.path);
      // The path the host chose at launch, not one from the phone.
      if (!ready) ready = await stat(tab.chat.transcriptPath).then((s) => s.isFile(), () => false);
      if (ready) {
        tab.chat.shown = true;
        if (sessionOf(row.worktreeId).tabs.includes(tab)) publish(row.worktreeId);
      } else if (Date.now() - started < TRUST_WATCH_MS) {
        timer = setTimeout(check, trustPollMs);
        timer.unref?.();
      }
    };
    void check();
  }

  // A turn the transcript left open (the agent crashed or was quit mid-turn) must not keep Stop up.
  const foregroundTimer = setInterval(() => {
    for (const [worktreeId, s] of sessions) for (const tab of s.tabs) if (tab.chat?.status.state === 'working') applyStatus(tab, worktreeId);
  }, FOREGROUND_CHECK_MS);
  foregroundTimer.unref?.();

  function startTerminal(row, params, owner = null) {
    const agent = params?.agent ?? params?.launchAgent ?? null;
    let argv = agent ? agentCommand(agent) : null;
    if (agent && !argv) throw new RpcError('agent_unknown', `Unknown agent: ${String(agent).slice(0, 40)}`);
    // Claude takes a session id the host chooses, so the chat view knows its transcript at once.
    const claude = agent === 'claude' ? chatSessions.startClaude({ cwd: row.path }) : null;
    if (claude) argv = [...argv, '--session-id', claude.sessionId];
    const prompt = agentPromptArg(agent, params?.agentPrompt);
    const shell = defaultShell();
    const posix = process.platform !== 'win32';
    if (prompt && !posix) throw new RpcError('invalid_argument', 'Starting an agent with a prompt needs a POSIX shell');
    const t = terminals.create({
      cwd: row.path, worktreeId: row.worktreeId, file: shell, args: posix ? ['-l'] : [],
      title: agent ? AGENT_TITLES[agent] ?? agent : shell.split(/[\\/]/).pop(), launchAgent: agent,
      cols: params?.viewport?.cols, rows: params?.viewport?.rows, owner,
      ...(prompt ? { env: { [AGENT_PROMPT_ENV]: prompt } } : {}),
    });
    // The agent runs inside a login shell, typed as its first command, so quitting it leaves a shell
    // rather than a dead tab. `command` (quick commands) is typed the same way: it is what the user
    // would type, from a device they paired with full access.
    const first = argv ? argv.map(shellQuote).join(' ') + (prompt ? ` "$${AGENT_PROMPT_ENV}"` : '')
      : typeof params?.command === 'string' ? params.command : null;
    if (first) terminals.write(t, `${first}\r`);
    const tab = {
      tabId: `tab-${randomUUID()}`, leafId: randomUUID(), handle: t.handle, title: t.title, launchAgent: agent,
      shellName: shell.split(/[\\/]/).pop(),
    };
    const launchedAt = Date.now();
    if (claude) {
      tab.chat = { agent: 'claude', sessionId: claude.sessionId, transcriptPath: claude.transcriptPath, status: initialTabStatus(launchedAt), shown: false };
      followStatus(tab, row.worktreeId, claude);
      revealWhenTrusted(tab, row, t);
    }
    if (agent === 'codex') {
      // Codex names its own session when it writes the first prompt; the tab gains it then.
      tab.chat = { agent: 'codex', sessionId: null, transcriptPath: null, status: initialTabStatus(launchedAt) };
      chatSessions.watchCodex({
        cwd: row.path, launchedAt, alive: () => terminals.get(t.handle) === t,
        onFound: (found) => {
          Object.assign(tab.chat, { sessionId: found.sessionId, transcriptPath: found.transcriptPath });
          log('chat-session-found', { agent: 'codex' });
          followStatus(tab, row.worktreeId, found);
          if (sessionOf(row.worktreeId).tabs.includes(tab)) publish(row.worktreeId);
        },
      });
    }
    const s = sessionOf(row.worktreeId);
    s.tabs.push(tab);
    if (params?.select !== false) s.activeTabId = tab.tabId;
    terminals.listen(t, (ev) => { if (ev.type === 'exit') removeTab(row.worktreeId, t.handle); });
    publish(row.worktreeId);
    return { tab, t };
  }

  /** Per-phone stream registries (conn.state lives as long as the connection). Each stop() is called on disconnect. */
  function registry(conn, name) {
    let m = conn.state.get(name);
    if (!m) {
      m = new Map(); conn.state.set(name, m);
      conn.onClose(() => { for (const stop of m.values()) stop(); m.clear(); });
    }
    return m;
  }
  const streamsOf = (conn) => registry(conn, 'terminal-streams');
  const tabStreamsOf = (conn) => registry(conn, 'tab-streams');

  /** Closes every terminal a phone started once that phone is no longer paired (revoked). */
  function closeTerminalsOf(isPaired) {
    let n = 0;
    for (const t of terminals.list()) {
      if (t.owner && !isPaired(t.owner)) { const w = t.worktreeId; terminals.close(t); removeTab(w, t.handle); n += 1; }
    }
    return n;
  }

  return {
    ...createChatMethods({ sessions: chatSessions, ...(chatPollMs ? { pollMs: chatPollMs, resolvePollMs: chatPollMs } : {}) }),
    ...createFilesMethods({ projects }),
    ...createQuickCommands({ stateDir }),
    [CLOSE_REVOKED]: closeTerminalsOf,
    'settings.get': () => {
      const found = detect();
      return { settings: { defaultTuiAgent: found[0] ?? 'claude', disabledTuiAgents: [], agentCmdOverrides: {} } };
    },
    'preflight.detectAgents': () => detect(),

    'session.tabs.list': async (p) => snapshot((await worktreeOf(p)).worktreeId),

    'session.tabs.subscribe': async (p, conn) => {
      const id = (await worktreeOf(p)).worktreeId;
      const subs = tabStreamsOf(conn);
      subs.get(conn.requestId)?.();
      const fn = (frame) => conn.push(frame);
      let set = tabSubscribers.get(id);
      if (!set) { set = new Set(); tabSubscribers.set(id, set); }
      set.add(fn);
      subs.set(conn.requestId, () => set.delete(fn));
      const snap = snapshot(id);
      conn.push({ type: 'snapshot', ...snap });
      conn.push({ type: 'updated', ...snap });
      return STREAMING;
    },
    'session.tabs.unsubscribe': (p, conn) => {
      const subs = tabStreamsOf(conn);
      const stop = subs.get(p?.subscriptionId);
      if (stop) { stop(); subs.delete(p.subscriptionId); }
      return { unsubscribed: true };
    },

    'session.tabs.createTerminal': async (p, conn) => {
      const key = typeof p?.clientMutationId === 'string' ? p.clientMutationId.slice(0, 128) : null;
      if (key && mutations.has(key)) return mutations.get(key);
      const row = await worktreeOf(p);
      const { tab } = startTerminal(row, p, conn?.deviceId ?? null);
      const result = { tab: { type: 'terminal', id: surfaceId(tab), terminal: tab.handle, title: tab.title }, publicationEpoch, snapshotVersion };
      if (key) {
        mutations.set(key, result);
        if (mutations.size > MUTATION_MEMORY) mutations.delete(mutations.keys().next().value);
      }
      return result;
    },

    'session.tabs.activate': async (p) => {
      const row = await worktreeOf(p);
      const s = sessionOf(row.worktreeId);
      const tab = s.tabs.find((t) => surfaceId(t) === p?.tabId || t.tabId === p?.tabId);
      if (tab && s.activeTabId !== tab.tabId) { s.activeTabId = tab.tabId; publish(row.worktreeId); }
      return { activated: Boolean(tab) };
    },

    'session.tabs.close': async (p) => {
      const row = await worktreeOf(p);
      const tab = sessionOf(row.worktreeId).tabs.find((t) => surfaceId(t) === p?.tabId || t.tabId === p?.tabId);
      if (tab) {
        const t = terminals.get(tab.handle);
        if (t) terminals.close(t);
        removeTab(row.worktreeId, tab.handle);
      }
      return { closed: Boolean(tab) };
    },

    'terminal.close': (p) => {
      const t = terminals.get(p?.terminal);
      if (t) { const w = t.worktreeId; terminals.close(t); removeTab(w, t.handle); sendQueues.delete(t.handle); }
      return { closed: Boolean(t) };
    },

    'terminal.list': async (p) => {
      const row = await worktreeOf(p);
      const s = sessionOf(row.worktreeId);
      const list = terminals.list(row.worktreeId).map((t) => ({
        handle: t.handle, worktreeId: t.worktreeId, title: t.title,
        isActive: s.tabs.some((x) => x.handle === t.handle && x.tabId === s.activeTabId),
        hasRunningProcess: !t.exited, connected: !t.exited,
      }));
      return { terminals: list, totalCount: list.length, truncated: false };
    },

    'terminal.subscribe': (p, conn) => {
      const t = terminalOf(p);
      const clientId = typeof p?.client?.id === 'string' ? p.client.id.slice(0, 128) : conn.deviceId;
      const subId = `${t.handle}:${clientId}`;
      const streams = streamsOf(conn);
      streams.get(subId)?.();
      // Resize first, so the scrollback reports the size the phone asked for (it re-subscribes until
      // the sizes match).
      if (p?.viewport && t.displayMode !== 'desktop') terminals.resize(t, p.viewport.cols, p.viewport.rows);
      conn.push({ type: 'subscribed', streamId: null });
      conn.push({ type: 'scrollback', serialized: terminals.scrollback(t), cols: t.cols, rows: t.rows, truncated: false, seq: t.seq });
      if (t.exited) { conn.push({ type: 'end' }, false); return STREAMING; }
      const stop = terminals.listen(t, (ev) => {
        if (ev.type === 'data') conn.push({ type: 'data', chunk: ev.chunk });
        else if (ev.type === 'exit') { conn.push({ type: 'end' }, false); streams.delete(subId); stop(); }
      });
      streams.set(subId, stop);
      streams.set(conn.requestId, stop);
      return STREAMING;
    },

    'terminal.unsubscribe': (p, conn) => {
      const streams = streamsOf(conn);
      // With a requestId, end only that request's stream: a cancel for an older stream that lands
      // after the phone re-subscribed must not stop the new one, which the slot key (terminal:client)
      // now names. Without a requestId, use the slot, as Orca's hosts that predate it do.
      const keys = typeof p?.requestId === 'string'
        ? [p.requestId]
        : [p?.subscriptionId, p?.client?.id ? `${p?.subscriptionId}:${p.client.id}` : null].filter((k) => typeof k === 'string');
      for (const k of keys) {
        const stop = streams.get(k);
        if (!stop) continue;
        stop();
        for (const [key, value] of streams) if (value === stop) streams.delete(key);
      }
      return { unsubscribed: true };
    },

    'terminal.updateViewport': (p) => {
      const t = terminalOf(p);
      if (t.displayMode !== 'desktop') terminals.resize(t, p?.viewport?.cols, p?.viewport?.rows);
      return { updated: true, applied: false, seq: t.seq };
    },

    'terminal.send': (p) => {
      const t = terminalOf(p);
      const text = typeof p?.text === 'string' ? p.text : '';
      if (text.length > MAX_SEND_CHARS) throw new RpcError('invalid_argument', 'Input too long');
      const suffix = (p?.enter ? '\r' : '') + (p?.interrupt ? '\x03' : '');
      // Sends to one terminal run in order, so a later keystroke cannot overtake a delayed Enter.
      const run = async () => {
        let bytesWritten = text ? terminals.write(t, text) : 0;
        if (suffix) {
          // Text and Enter in one write reach a TUI agent as a paste, and Codex then keeps the
          // Enter in its input box instead of submitting. Orca waits for the paste to settle
          // first (agent-prompt-injection.ts): 500 ms plus the time to ingest the bytes.
          if (text) await new Promise((r) => setTimeout(r, submitDelayMs(text)));
          bytesWritten += terminals.write(t, suffix);
        }
        return { send: { handle: t.handle, accepted: !t.exited, bytesWritten } };
      };
      const result = (sendQueues.get(t.handle) ?? Promise.resolve()).then(run, run);
      sendQueues.set(t.handle, result.catch(() => {}));
      return result;
    },

    'terminal.focus': () => ({ focused: true }),

    // A tab rename. An empty or null title restores the tab's own name.
    'terminal.rename': (p) => {
      const t = terminalOf(p);
      if (p?.title !== null && typeof p?.title !== 'string') throw new RpcError('invalid_argument', 'Missing title');
      // eslint-disable-next-line no-control-regex
      const title = (p.title ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, MAX_TITLE) || null;
      const tab = sessionOf(t.worktreeId).tabs.find((x) => x.handle === t.handle);
      if (tab) {
        tab.title = title ?? t.title;
        publish(t.worktreeId);
      }
      return { rename: { handle: t.handle, tabId: tab ? surfaceId(tab) : null, title } };
    },

    // 'auto': the phone drives the terminal's size; 'desktop': it keeps its size and the phone scales
    // to fit. There is no desktop window here, so 'desktop' simply stops phone resizes.
    'terminal.setDisplayMode': (p) => {
      const t = terminalOf(p);
      if (p?.mode !== 'auto' && p?.mode !== 'desktop') throw new RpcError('invalid_argument', 'Invalid display mode');
      t.displayMode = p.mode;
      if (p.mode === 'auto' && p.viewport) terminals.resize(t, p.viewport.cols, p.viewport.rows);
      return { mode: p.mode, seq: t.seq };
    },
  };
}
