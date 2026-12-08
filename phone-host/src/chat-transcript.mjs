// Reading an agent's JSONL transcript for the phone's chat view: a bounded tail window (newest N
// messages, with a byte cursor to page older ones), incremental reads of what was appended since,
// and a small watcher. Ported from Orca (src/main/native-chat/transcript-tail-reader.ts,
// transcript-incremental-reader.ts, transcript-tail-boundary.ts, transcript-fallback-id.ts,
// transcript-watch-engine.ts; MIT, see NOTICE), without Orca's WSL and SSH paths.
import { watch } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { decodeClaudeTranscriptLine, decodeCodexTranscriptLine } from './chat-decode.mjs';
import { decodeClaudeTurnLifecycle, decodeCodexTurnLifecycle } from './chat-lifecycle.mjs';

export const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const TAIL_CHUNK_BYTES = 64 * 1024;
const APPEND_BATCH = 40;

export const DECODERS = {
  claude: { decode: decodeClaudeTranscriptLine, lifecycle: decodeClaudeTurnLifecycle },
  codex: { decode: decodeCodexTranscriptLine, lifecycle: decodeCodexTurnLifecycle },
};

/** Stable JSONL position id shared by tail reads and incremental reads. */
export const fallbackId = (filePath, offset) => `${filePath}:${offset.toString().padStart(16, '0')}`;

async function readAt(fh, length, position) {
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await fh.read(buf, 0, length, position);
  return bytesRead === length ? buf : null;
}

/** End offset (exclusive) of the last newline-terminated line at or before `end`. */
async function lastCompleteLineEnd(fh, end) {
  const last = await readAt(fh, 1, end - 1);
  if (!last) return 0;
  if (last[0] === 0x0a) return end;
  let cursor = end;
  while (cursor > 0) {
    const start = Math.max(0, cursor - TAIL_CHUNK_BYTES);
    const buf = await readAt(fh, cursor - start, start);
    if (!buf) return 0;
    const nl = buf.lastIndexOf(0x0a);
    if (nl !== -1) return start + nl + 1;
    cursor = start;
  }
  return 0;
}

/**
 * The newest `limit` messages ending at `endOffset` (default: end of file). With
 * `includeTrailingLine` a final line without a newline is read too (page reads); the watcher
 * leaves it for the incremental reader so a half-written record is never decoded.
 */
export async function readTail(filePath, agent, { limit, endOffset, includeTrailingLine = false }) {
  const { decode, lifecycle: decodeLifecycle } = DECODERS[agent];
  const size = (await stat(filePath)).size;
  const end = Math.min(size, endOffset ?? Number.MAX_SAFE_INTEGER);
  const empty = { messages: [], consumedTo: 0, hasMore: false, beforeOffset: 0 };
  if (end === 0) return empty;
  const fh = await open(filePath, 'r');
  let lifecycle;
  try {
    const consumedTo = includeTrailingLine ? end : await lastCompleteLineEnd(fh, end);
    if (consumedTo === 0) return empty;
    const final = await readAt(fh, 1, consumedTo - 1);
    if (!final) return empty;
    let cursor = consumedTo - (final[0] === 0x0a ? 1 : 0);
    const newestFirst = [];
    let parts = []; let partBytes = 0; let oversized = false;
    const retain = (part) => {
      if (oversized) return;
      partBytes += part.length;
      if (partBytes > MAX_RECORD_BYTES) { parts = []; oversized = true; return; }
      parts.push(part);
    };
    const decodeLine = (lineOffset) => {
      if (oversized) return;
      let line = (parts.length === 1 ? parts[0] : Buffer.concat(parts.toReversed())).toString('utf8');
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) return;
      try { JSON.parse(line); } catch { return; } // a malformed record is skipped
      const id = fallbackId(filePath, lineOffset);
      lifecycle ??= decodeLifecycle(line, id) ?? undefined;
      const message = decode(line, id);
      if (message) newestFirst.push({ message, offset: lineOffset });
    };
    const reset = () => { parts = []; partBytes = 0; oversized = false; };
    while (cursor > 0 && newestFirst.length <= limit) {
      const start = Math.max(0, cursor - TAIL_CHUNK_BYTES);
      const buf = await readAt(fh, cursor - start, start);
      if (!buf) break; // the file shrank mid-walk
      let segmentEnd = buf.length;
      for (let i = buf.length - 1; i >= 0 && newestFirst.length <= limit; i--) {
        if (buf[i] !== 0x0a) continue;
        retain(buf.subarray(i + 1, segmentEnd));
        decodeLine(start + i + 1);
        reset();
        segmentEnd = i;
      }
      if (segmentEnd > 0) retain(buf.subarray(0, segmentEnd));
      cursor = start;
    }
    if (cursor === 0 && parts.length > 0 && newestFirst.length <= limit) decodeLine(0);
    const chronological = newestFirst.toReversed();
    const selected = limit > 0 ? chronological.slice(Math.max(0, chronological.length - limit)) : [];
    return {
      messages: selected.map((e) => e.message),
      ...(lifecycle ? { lifecycle } : {}),
      consumedTo,
      hasMore: limit > 0 && chronological.length > limit,
      beforeOffset: selected[0]?.offset ?? end,
    };
  } finally {
    await fh.close();
  }
}

export const newIncrementalState = () => ({ offset: 0, pending: [], pendingStart: 0, pendingBytes: 0, dropping: false });

/** Messages appended since `state.offset`; a trailing partial line stays pending in `state`. */
export async function readAppended(filePath, agent, state, onBatch) {
  const { decode, lifecycle: decodeLifecycle } = DECODERS[agent];
  const end = (await stat(filePath)).size;
  const messages = [];
  let lifecycle;
  if (end <= state.offset) return { messages, lifecycle };
  const fh = await open(filePath, 'r');
  try {
    let pos = state.offset;
    while (pos < end) {
      const chunk = await readAt(fh, Math.min(TAIL_CHUNK_BYTES, end - pos), pos);
      if (!chunk) break;
      let segStart = 0;
      let nl = chunk.indexOf(0x0a);
      while (nl >= 0) {
        retain(chunk.subarray(segStart, nl));
        if (!state.dropping) decodeLine();
        state.pending = []; state.pendingBytes = 0; state.dropping = false; state.pendingStart = pos + nl + 1;
        segStart = nl + 1;
        nl = chunk.indexOf(0x0a, segStart);
      }
      if (segStart < chunk.length) retain(chunk.subarray(segStart));
      pos += chunk.length;
      state.offset = pos;
    }
  } finally {
    await fh.close();
  }
  return { messages, lifecycle };

  function retain(part) {
    if (state.dropping) return;
    state.pendingBytes += part.length;
    if (state.pendingBytes > MAX_RECORD_BYTES) { state.pending = []; state.dropping = true; return; }
    state.pending.push(Buffer.from(part));
  }
  function decodeLine() {
    let line = Buffer.concat(state.pending).toString('utf8');
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) return;
    const id = fallbackId(filePath, state.pendingStart);
    lifecycle = decodeLifecycle(line, id) ?? lifecycle;
    const message = decode(line, id);
    if (!message) return;
    messages.push(message);
    if (onBatch && messages.length >= APPEND_BATCH) onBatch(messages.splice(0));
  }
}

/**
 * Tails one transcript file: the first drain emits a snapshot of the newest `limit` messages,
 * later drains emit appended messages, and a truncated or replaced file emits a replacement
 * window. Wakes on fs.watch and on a poll (fs.watch alone misses some rewrites). Timers are
 * unref'd so a forgotten watcher never keeps the process alive.
 * @param {{ filePath: string, agent: 'claude'|'codex', limit: number, pollMs?: number,
 *   onSnapshot: Function, onAppend: Function, onReplace: Function, onError?: Function }} o
 */
export function watchTranscript(o) {
  let closed = false; let reading = false; let again = false; let first = true;
  let version = null; let fsw = null;
  const state = newIncrementalState();
  const snapshot = async () => {
    const r = await readTail(o.filePath, o.agent, { limit: o.limit });
    Object.assign(state, newIncrementalState(), { offset: r.consumedTo, pendingStart: r.consumedTo });
    return r;
  };
  async function drainOnce() {
    const st = await stat(o.filePath);
    const replaced = version !== null && (st.ino !== version.ino || st.size < state.offset);
    version = { ino: st.ino, size: st.size };
    if (first) {
      first = false;
      const r = await snapshot();
      if (!closed) o.onSnapshot(r);
      return;
    }
    if (replaced) {
      const r = await snapshot();
      if (!closed) o.onReplace(r);
      return;
    }
    const { messages, lifecycle } = await readAppended(o.filePath, o.agent, state, (batch) => { if (!closed) o.onAppend(batch); });
    if (!closed && (messages.length > 0 || lifecycle)) o.onAppend(messages, lifecycle);
  }
  async function drain() {
    if (closed) return;
    if (reading) { again = true; return; }
    reading = true;
    try {
      do { again = false; await drainOnce(); } while (again && !closed);
    } catch (e) {
      if (first && !closed) o.onError?.(e);
    } finally { reading = false; }
  }
  const timer = setInterval(() => void drain(), o.pollMs ?? 750);
  timer.unref?.();
  try { fsw = watch(o.filePath, () => void drain()); fsw.on('error', () => {}); fsw.unref?.(); } catch { fsw = null; }
  void drain();
  return () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    try { fsw?.close(); } catch { /* already closed */ }
  };
}
