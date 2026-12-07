// The phone's chat view for Claude Code and Codex tabs: nativeChat.readSession (a page of
// history), nativeChat.subscribe (a tail window, then live appends) and nativeChat.unsubscribe.
// Request and frame shapes follow Orca (src/main/runtime/rpc/methods/native-chat.ts,
// native-chat-rpc-block-sanitize.ts, native-chat-rpc-image-block.ts,
// src/shared/rpc-contract/native-chat-params.ts; MIT, see NOTICE), with the mobile payload limits.
// Only sessions this host started are readable (chat-sessions.mjs); a phone-supplied
// `transcriptPath` is accepted for compatibility and never used.
import { readTail, watchTranscript } from './chat-transcript.mjs';
import { CHAT_AGENTS } from './chat-sessions.mjs';
import { RpcError, STREAMING } from './rpc.mjs';

const DEFAULT_WINDOW = 40;
export const MAX_WINDOW = 2000;
const UNFLUSHED_SETTLE_MS = 1_500;
const UNAVAILABLE = 'Transcript unavailable';
const TEXT_CAP = 64_000; const BLOCK_CAP = 4000; const INPUT_ITEMS_CAP = 20; const INPUT_NODE_CAP = 100;
const IMAGE_META_CAP = 512;
const MARK = '\n… (truncated)';

const clip = (t, cap) => (t.length > cap ? t.slice(0, cap) + MARK : t);
const boundedMeta = (v) => (typeof v === 'string' && v.length <= IMAGE_META_CAP ? v : undefined);

function sanitizeToolInput(value, budget, depth) {
  budget.nodes -= 1;
  if (budget.nodes < 0 || budget.remaining <= 0) return '… (truncated)';
  if (typeof value === 'string') {
    const n = Math.min(value.length, budget.remaining);
    budget.remaining -= n;
    return n < value.length ? `${value.slice(0, n)}… (truncated)` : value;
  }
  if (!value || typeof value !== 'object' || depth >= 5) return value && typeof value === 'object' ? '… (truncated)' : value;
  if (Array.isArray(value)) {
    const out = value.slice(0, INPUT_ITEMS_CAP).map((v) => sanitizeToolInput(v, budget, depth + 1));
    if (value.length > INPUT_ITEMS_CAP) out.push('… (truncated)');
    return out;
  }
  const out = {}; let count = 0;
  for (const key of Object.keys(value)) {
    if (count >= INPUT_ITEMS_CAP || budget.remaining <= 0) { out['…'] = 'truncated'; break; }
    let k = key.slice(0, Math.min(key.length, budget.remaining, 128));
    if (Object.hasOwn(out, k)) k = `${k}~${count}`;
    budget.remaining -= k.length;
    out[k] = sanitizeToolInput(value[key], budget, depth + 1);
    count += 1;
  }
  return out;
}

/** Orca's mobile payload diet: no inline image bytes, long bodies clipped. */
export function sanitizeBlock(b) {
  if (b.type === 'image-ref') {
    const path = boundedMeta(b.path); const url0 = boundedMeta(b.url); const alt = boundedMeta(b.alt);
    const url = url0 && !/^data:/i.test(url0.trimStart()) ? url0 : undefined;
    return { type: 'image-ref', ...(path ? { path } : {}), ...(url ? { url } : {}), ...(alt ? { alt } : {}) };
  }
  if (b.type === 'text') return b.text.length > TEXT_CAP ? { ...b, text: clip(b.text, TEXT_CAP) } : b;
  if (b.type === 'tool-result') return b.output.length > BLOCK_CAP ? { ...b, output: clip(b.output, BLOCK_CAP) } : b;
  if (b.type === 'tool-call') return { ...b, input: sanitizeToolInput(b.input, { remaining: BLOCK_CAP, nodes: INPUT_NODE_CAP }, 0) };
  return b;
}
const sanitize = (messages) => messages.map((m) => ({ ...m, blocks: m.blocks.map(sanitizeBlock) }));

function page(r, limit) {
  const w = Math.min(Math.max(limit, 1), MAX_WINDOW);
  const messages = r.messages.length > w ? r.messages.slice(-w) : r.messages;
  return { messages: sanitize(messages), hasMore: r.hasMore, beforeOffset: r.beforeOffset };
}

/** Validates params the way Orca's NativeChatSession schema does. */
function chatParams(p) {
  const agent = typeof p?.agent === 'string' ? p.agent : '';
  const sessionId = typeof p?.sessionId === 'string' ? p.sessionId : '';
  if (!agent) throw new RpcError('invalid_argument', 'Missing agent');
  if (!sessionId) throw new RpcError('invalid_argument', 'Missing session id');
  let limit = DEFAULT_WINDOW;
  if (p.limit !== undefined) {
    if (!Number.isInteger(p.limit) || p.limit <= 0) throw new RpcError('invalid_argument', 'Invalid limit');
    limit = Math.min(p.limit, MAX_WINDOW);
  }
  if (p.beforeOffset !== undefined && (!Number.isInteger(p.beforeOffset) || p.beforeOffset < 0)) {
    throw new RpcError('invalid_argument', 'Invalid beforeOffset');
  }
  const subscriptionId = typeof p.subscriptionId === 'string' && p.subscriptionId ? p.subscriptionId.slice(0, 256) : null;
  return {
    agent, sessionId, limit, beforeOffset: p.beforeOffset, subscriptionId,
    pendingCapable: p.capabilities?.transcriptPending === 1,
  };
}

/**
 * @param {{ sessions: ReturnType<typeof import('./chat-sessions.mjs').createChatSessions>,
 *   pollMs?: number, resolvePollMs?: number }} deps
 */
export function createChatMethods({ sessions, pollMs = 750, resolvePollMs = 500 }) {
  const lookup = (q) => (CHAT_AGENTS.has(q.agent) ? sessions.find(q.agent, q.sessionId) : null);

  function streamsOf(conn) {
    let m = conn.state.get('chat-streams');
    if (!m) {
      m = new Map(); conn.state.set('chat-streams', m);
      conn.onClose(() => { for (const stop of m.values()) stop(false); m.clear(); });
    }
    return m;
  }

  return {
    'nativeChat.readSession': async (p) => {
      const q = chatParams(p);
      const s = lookup(q);
      const file = s ? await sessions.resolveFile(s) : null;
      if (!file) return { error: UNAVAILABLE, notFound: true };
      try {
        const r = await readTail(file, s.agent, { limit: q.limit, endOffset: q.beforeOffset, includeTrailingLine: true });
        return { ...page(r, q.limit), ...(q.beforeOffset === undefined && r.lifecycle ? { lifecycle: r.lifecycle } : {}) };
      } catch (e) {
        return e?.code === 'ENOENT' ? { error: UNAVAILABLE, notFound: true } : { error: UNAVAILABLE };
      }
    },

    'nativeChat.subscribe': async (p, conn) => {
      const q = chatParams(p);
      const streams = streamsOf(conn);
      const token = q.subscriptionId ?? `${q.agent}:${q.sessionId}`;
      streams.get(token)?.(true);
      let closed = false; let stopWatch = () => {}; let resolveTimer = null; let settleTimer = null;
      let snapshotSent = false; let errorSent = false;
      const push = (frame) => { if (!closed) conn.push(frame); };
      const stop = (sendEnd = true) => {
        if (closed) return;
        closed = true;
        stopWatch();
        if (resolveTimer) clearTimeout(resolveTimer);
        if (settleTimer) clearTimeout(settleTimer);
        if (streams.get(token) === stop) streams.delete(token);
        if (streams.get(conn.requestId) === stop) streams.delete(conn.requestId);
        if (sendEnd) conn.push({ type: 'end' }, false);
      };
      streams.set(token, stop);
      streams.set(conn.requestId, stop);

      const s = lookup(q);
      if (!s) { push({ type: 'snapshot', messages: [], hasMore: false, error: UNAVAILABLE }); return STREAMING; }

      const install = (file) => {
        stopWatch = watchTranscript({
          filePath: file, agent: s.agent, limit: q.limit, pollMs,
          onSnapshot: (r) => {
            snapshotSent = true;
            push({ type: 'snapshot', ...page(r, q.limit), ...(r.lifecycle ? { lifecycle: r.lifecycle } : {}) });
          },
          onReplace: (r) => push({ type: 'replacement', ...page(r, q.limit), ...(r.lifecycle ? { lifecycle: r.lifecycle } : {}) }),
          onAppend: (messages, lifecycle) => push({ type: 'appended', messages: sanitize(messages), ...(lifecycle ? { lifecycle } : {}) }),
          onError: () => {
            if (errorSent || snapshotSent) return;
            errorSent = true;
            push({ type: 'snapshot', messages: [], hasMore: false, beforeOffset: 0, error: UNAVAILABLE });
          },
        });
      };
      // A new session's transcript appears at its first prompt: keep looking until it does.
      let delay = resolvePollMs;
      const attempt = async () => {
        resolveTimer = null;
        if (closed) return;
        const file = await sessions.resolveFile(s).catch(() => null);
        if (closed) return;
        if (file) { if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; } install(file); return; }
        resolveTimer = setTimeout(attempt, delay); resolveTimer.unref?.();
        delay = Math.min(delay * 2, 5_000);
      };
      if (q.pendingCapable) {
        settleTimer = setTimeout(() => {
          settleTimer = null;
          if (!snapshotSent) push({ type: 'snapshot', messages: [], hasMore: false, pending: true });
        }, UNFLUSHED_SETTLE_MS);
        settleTimer.unref?.();
      }
      await attempt();
      return STREAMING;
    },

    'nativeChat.unsubscribe': (p, conn) => {
      const streams = streamsOf(conn);
      const id = typeof p?.subscriptionId === 'string' && p.subscriptionId ? p.subscriptionId.slice(0, 256) : null;
      if (id) streams.get(id)?.(true);
      else for (const stop of [...new Set(streams.values())]) stop(true);
      return { unsubscribed: true };
    },
  };
}
