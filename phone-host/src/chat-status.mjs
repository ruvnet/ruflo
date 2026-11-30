// Live turn state for a Claude/Codex tab, so the phone's chat view shows "working" and its Stop
// button. The host owns these sessions from their first line, so it folds the whole transcript from
// byte 0 (a tail window can miss the turn's opening line) with the ported turn lifecycle
// (chat-lifecycle.mjs). Also picks up the model the agent reports (Claude `message.model`, Codex
// `turn_context.payload.model`) and the user's latest prompt. State shapes follow Orca's
// AgentStatusEntry (src/shared/agent-status-types.ts; MIT, see NOTICE).
import { watch } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { asRecord, parseJsonObject, parseTimestamp } from './chat-decode.mjs';
import { isKnownHarnessInjectedUserTurnText } from './chat-lifecycle.mjs';
import { DECODERS, MAX_RECORD_BYTES } from './chat-transcript.mjs';

const READ_CHUNK = 256 * 1024;
const PROMPT_CAP = 500;
const MODEL_CAP = 128;

/** The model id a transcript line reports, if any. */
export function lineModel(agent, record) {
  const m = agent === 'codex'
    ? (record.type === 'turn_context' ? asRecord(record.payload)?.model : null)
    : (record.type === 'assistant' ? asRecord(record.message)?.model : null);
  return typeof m === 'string' && m && m.length <= MODEL_CAP && m !== '<synthetic>' ? m : null;
}

/** The text of a real user prompt (not a tool result or harness notice), clipped, else null. */
export function linePrompt(agent, line, id) {
  const m = DECODERS[agent].decode(line, id);
  if (m?.role !== 'user' || m.blocks.some((b) => b.type === 'tool-result')) return null;
  const text = m.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  if (!text || isKnownHarnessInjectedUserTurnText(text)) return null;
  return text.length > PROMPT_CAP ? text.slice(0, PROMPT_CAP) : text;
}

/** A Claude record that can only appear inside a turn: a tool call or its result. */
function continuesTurn(record) {
  if (record.type === 'assistant' && asRecord(record.message)?.stop_reason === 'tool_use') return true;
  const content = asRecord(record.message)?.content;
  if (!Array.isArray(content)) return false;
  const kind = record.type === 'assistant' ? 'tool_use' : record.type === 'user' ? 'tool_result' : null;
  return Boolean(kind) && content.some((b) => asRecord(b)?.type === kind);
}

/**
 * Folds transcript lines into { state: 'working'|'done', interrupted, model, prompt }.
 * Only a lifecycle line moves the state; everything else is carried along.
 */
export function createStatusFold(agent) {
  const { lifecycle } = DECODERS[agent];
  const status = { state: 'done', interrupted: false, model: null, prompt: '', turnStartedAt: null };
  let n = 0; let soft = false;
  return {
    status,
    /** @returns {boolean} whether anything visible changed */
    line(line) {
      n += 1;
      const record = parseJsonObject(line);
      if (!record) return false;
      const before = JSON.stringify(status);
      const id = `line-${n}`;
      const lc = lifecycle(line, id);
      if (lc?.state === 'working') {
        if (status.state !== 'working') status.turnStartedAt = lc.timestamp ?? Date.now();
        Object.assign(status, { state: 'working', interrupted: false });
        soft = false;
      } else if (lc) {
        Object.assign(status, { state: 'done', interrupted: lc.state === 'interrupted', turnStartedAt: null });
        // Claude without a stop_reason: text or thinking that looked final may still be followed by a tool call.
        soft = agent === 'claude' && lc.state === 'completed' && asRecord(record.message)?.stop_reason == null;
      } else if (agent === 'claude' && continuesTurn(record) && (soft || (record.type === 'assistant' && !status.interrupted))) {
        // A tool call always belongs to an open turn: this also opens turns whose prompt the lifecycle
        // skips as harness text, such as a slash command (`<command-name>/init</command-name>`).
        Object.assign(status, { state: 'working', interrupted: false, turnStartedAt: parseTimestamp(record.timestamp) ?? Date.now() });
        soft = false;
      }
      const model = lineModel(agent, record);
      if (model) status.model = model;
      const prompt = linePrompt(agent, line, id);
      if (prompt) status.prompt = prompt;
      return JSON.stringify(status) !== before;
    },
  };
}

/**
 * Watches one session's transcript and calls onChange(status) whenever the folded status changes.
 * `resolveFile()` returns the confined transcript path or null while it does not exist yet.
 * @param {{ agent: 'claude'|'codex', resolveFile: () => Promise<string|null>, onChange: Function, pollMs?: number }} o
 * @returns {() => void} stop
 */
export function watchChatStatus({ agent, resolveFile, onChange, pollMs = 750 }) {
  const fold = createStatusFold(agent);
  let closed = false; let file = null; let offset = 0; let ino = null; let reading = false; let again = false;
  let pending = []; let pendingBytes = 0; let dropping = false; let fsw = null;

  const reset = () => {
    Object.assign(fold.status, { state: 'done', interrupted: false, model: null, prompt: '', turnStartedAt: null });
    offset = 0; pending = []; pendingBytes = 0; dropping = false;
  };
  const takeLine = () => {
    const line = dropping ? '' : Buffer.concat(pending).toString('utf8').replace(/\r$/, '');
    pending = []; pendingBytes = 0; dropping = false;
    return line && fold.line(line);
  };

  async function readMore() {
    const st = await stat(file);
    if (ino !== null && (st.ino !== ino || st.size < offset)) { reset(); onChange({ ...fold.status }); }
    ino = st.ino;
    if (st.size <= offset) return;
    const fh = await open(file, 'r');
    let changed = false;
    try {
      while (offset < st.size && !closed) {
        const len = Math.min(READ_CHUNK, st.size - offset);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fh.read(buf, 0, len, offset);
        if (bytesRead <= 0) break;
        let start = 0;
        for (let nl = buf.indexOf(0x0a, 0); nl !== -1 && nl < bytesRead; nl = buf.indexOf(0x0a, start)) {
          keep(buf.subarray(start, nl));
          if (takeLine()) changed = true;
          start = nl + 1;
        }
        if (start < bytesRead) keep(buf.subarray(start, bytesRead));
        offset += bytesRead;
      }
    } finally { await fh.close(); }
    if (changed && !closed) onChange({ ...fold.status });
  }
  function keep(part) {
    if (dropping) return;
    pendingBytes += part.length;
    if (pendingBytes > MAX_RECORD_BYTES) { pending = []; dropping = true; return; }
    pending.push(Buffer.from(part));
  }

  async function tick() {
    if (closed) return;
    if (reading) { again = true; return; }
    reading = true;
    try {
      do {
        again = false;
        if (!file) {
          file = await resolveFile().catch(() => null);
          if (file && !closed) { try { fsw = watch(file, () => void tick()); fsw.on('error', () => {}); fsw.unref?.(); } catch { fsw = null; } }
        }
        if (file) await readMore();
      } while (again && !closed);
    } catch { /* the file may be mid-rewrite; the next poll retries */ } finally { reading = false; }
  }
  const timer = setInterval(() => void tick(), pollMs);
  timer.unref?.();
  void tick();
  return () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    try { fsw?.close(); } catch { /* already closed */ }
  };
}

const HISTORY_MAX = 20;

/** A tab's status before its transcript says anything: an idle session boundary. */
export const initialTabStatus = (now = Date.now()) => ({
  state: 'done', boundary: true, interrupted: false, model: null, prompt: '', turnStartedAt: null,
  since: now, updatedAt: now, history: [],
});

/**
 * The tab status after a fold update. `running` false (the agent is no longer the terminal's
 * foreground process) forces done: a stale "working" would offer Stop, and Stop sends Escape into
 * whatever runs there now. Returns the same object when nothing visible changed.
 */
export function nextTabStatus(prev, folded, running, now = Date.now()) {
  const state = folded.state === 'working' && running ? 'working' : 'done';
  const interrupted = state === 'done' && folded.interrupted;
  const boundary = prev.boundary && state === 'done' && prev.state === 'done';
  const next = {
    ...prev, state, interrupted, boundary, model: folded.model ?? prev.model, prompt: folded.prompt || prev.prompt,
    turnStartedAt: state === 'working' ? folded.turnStartedAt ?? prev.turnStartedAt ?? now : null,
  };
  const same = ['state', 'interrupted', 'boundary', 'model', 'prompt', 'turnStartedAt'].every((k) => next[k] === prev[k]);
  if (same) return prev;
  if (state !== prev.state) {
    next.history = [...prev.history, { state: prev.state, prompt: prev.prompt, startedAt: prev.since, ...(prev.interrupted ? { interrupted: true } : {}) }].slice(-HISTORY_MAX);
    next.since = now;
  }
  next.updatedAt = now;
  return next;
}

/** The status fields of Orca's AgentStatusEntry for a tab status. */
export function statusFields(s) {
  return {
    state: s.state, prompt: s.prompt, updatedAt: s.updatedAt, stateStartedAt: s.since, stateHistory: s.history,
    ...(s.boundary ? { sessionBoundary: true } : {}),
    ...(s.interrupted ? { interrupted: true } : {}),
    ...(s.turnStartedAt ? { turnStartedAt: s.turnStartedAt } : {}),
    ...(s.model ? { model: s.model } : {}),
  };
}
