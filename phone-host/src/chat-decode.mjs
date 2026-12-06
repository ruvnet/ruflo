// One transcript line -> one native-chat message, for Claude Code and Codex. Ported from Orca
// (src/main/native-chat/transcript-line-decoders-claude.ts, -codex.ts, transcript-record-blocks.ts,
// transcript-turn-markers.ts, src/shared/claude-pasted-content.ts; MIT, see NOTICE). The output is
// Orca's NativeChatMessage wire shape (src/shared/native-chat-types.ts), which the phone renders.
// Decoders are stateless and never throw: unknown or empty records return null.

export const INTERRUPTED_STATUS_TEXT = 'Conversation interrupted';
export const CODEX_EVENT_TURN_STARTED = 'task_started';
export const CODEX_EVENT_TURN_COMPLETE = 'task_complete';
export const CODEX_EVENT_TURN_ABORTED = 'turn_aborted';
const MAX_EDIT_PATCH_HUNKS = 40;
const MAX_EDIT_PATCH_HUNK_LINES = 400;
const IMAGE_SOURCE_MARKER = /^\[Image:\s*source:\s*(.+?)\]\s*$/;

export const asRecord = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

export function extractString(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

export function parseJsonObject(line) {
  if (!line.trim()) return null;
  try { return asRecord(JSON.parse(line)); } catch { return null; }
}

export function timestampMs(v) {
  if (typeof v === 'string') { const p = Date.parse(v); return Number.isFinite(p) ? p : NaN; }
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return NaN;
  return v > 1_000_000_000_000 ? v : v * 1000;
}

export function parseTimestamp(v) {
  const p = timestampMs(v);
  return Number.isFinite(p) ? p : null;
}

/** The `interruptedMessageId` on Claude's injected interrupt notice (a user row), else undefined. */
export function claudeInterruptedMessageId(record) {
  if (record.type !== 'user') return undefined;
  return extractString(record.interruptedMessageId) ?? undefined;
}

// ── record blocks ───────────────────────────────────────────────────────────

/** Coerce an arbitrary tool-result payload into one output string. */
export function toolResultOutput(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) {
    const r = asRecord(value);
    if (r) { const t = extractString(r.text) ?? extractString(r.content); if (t) return t; }
    return value === undefined || value === null ? '' : JSON.stringify(value);
  }
  const parts = [];
  for (const item of value) {
    if (typeof item === 'string') { parts.push(item); continue; }
    const r = asRecord(item);
    const t = extractString(r?.text) ?? extractString(r?.content);
    if (t) parts.push(t);
  }
  return parts.join('\n');
}

/** The blocks for one Claude content array (string or block[]). */
export function claudeContentBlocks(content) {
  if (typeof content === 'string') return content.trim() ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const item of content) {
    if (typeof item === 'string') { if (item.trim()) blocks.push({ type: 'text', text: item }); continue; }
    const r = asRecord(item);
    const block = r ? claudeContentBlock(r) : null;
    if (block) blocks.push(block);
  }
  return blocks;
}

function claudeContentBlock(r) {
  switch (r.type) {
    case 'text': { const text = extractString(r.text); return text ? { type: 'text', text } : null; }
    case 'thinking': {
      const text = extractString(r.thinking) ?? extractString(r.text);
      return text ? { type: 'text', text } : null;
    }
    case 'tool_use': {
      const name = extractString(r.name) ?? 'tool';
      const callId = extractString(r.id);
      return { type: 'tool-call', name, input: r.input, ...(callId ? { callId } : {}) };
    }
    case 'tool_result': {
      const callId = extractString(r.tool_use_id);
      return { type: 'tool-result', output: toolResultOutput(r.content), ...(callId ? { callId } : {}), ...(r.is_error === true ? { isError: true } : {}) };
    }
    case 'image': {
      const source = asRecord(r.source);
      const url = extractString(source?.url) ?? extractString(r.url);
      const path = extractString(r.path);
      const alt = extractString(r.alt) ?? undefined;
      if (!url && !path) return null;
      return { type: 'image-ref', ...(path ? { path } : {}), ...(url ? { url } : {}), ...(alt ? { alt } : {}) };
    }
    default: return null;
  }
}

// ── Claude ──────────────────────────────────────────────────────────────────

function claudeEditPatch(record) {
  const result = asRecord(record.toolUseResult);
  const raw = result?.structuredPatch;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const hunks = [];
  for (const entry of raw.slice(0, MAX_EDIT_PATCH_HUNKS)) {
    const h = asRecord(entry);
    if (typeof h?.oldStart !== 'number' || typeof h.newStart !== 'number' || !Array.isArray(h.lines)) continue;
    hunks.push({
      oldStart: h.oldStart, oldLines: typeof h.oldLines === 'number' ? h.oldLines : 0,
      newStart: h.newStart, newLines: typeof h.newLines === 'number' ? h.newLines : 0,
      lines: h.lines.slice(0, MAX_EDIT_PATCH_HUNK_LINES).filter((l) => typeof l === 'string'),
    });
  }
  if (hunks.length === 0) return null;
  const filePath = extractString(result?.filePath);
  return { ...(filePath ? { filePath } : {}), hunks };
}

function withEditPatch(blocks, patch) {
  let attached = false;
  return blocks.map((b) => {
    if (attached || b.type !== 'tool-result') return b;
    attached = true;
    return { ...b, editPatch: patch };
  });
}

/** Claude wraps a whole pasted text block; prose around it is still literal user text. */
export function unwrapClaudePastedContent(text) {
  const trimmed = text.trim();
  const open = /^<pasted_content(?: id="([^"<>\r\n]{1,64})")?>\r?\n/.exec(trimmed);
  if (!open) return text;
  const close = open[1] ? `</pasted_content id="${open[1]}">` : '</pasted_content>';
  if (!trimmed.endsWith(close)) return text;
  const body = trimmed.slice(open[0].length, -close.length);
  const ambiguous = open[1]
    ? body.includes(close) || body.includes(`<pasted_content id="${open[1]}">`)
    : body.includes('<pasted_content') || body.includes('</pasted_content');
  if (!body.endsWith('\n') || ambiguous) return text;
  return body.slice(0, body.endsWith('\r\n') ? -2 : -1);
}

const unwrapPasted = (b) => {
  if (b.type !== 'text') return b;
  const text = unwrapClaudePastedContent(b.text);
  return text === b.text ? b : { ...b, text };
};

const isImageSourceRecord = (blocks) => blocks.length > 0
  && blocks.every((b) => b.type === 'text' && IMAGE_SOURCE_MARKER.test(b.text));

export function decodeClaudeTranscriptLine(line, fallbackId) {
  const record = parseJsonObject(line);
  if (!record) return null;
  const role = record.type;
  if (role !== 'user' && role !== 'assistant') return null;
  const timestamp = parseTimestamp(record.timestamp);
  const recordMessageId = extractString(record.uuid) ?? fallbackId;
  const parentUuid = extractString(record.parentUuid);
  const parent = parentUuid ? { parentId: parentUuid } : {};
  if (claudeInterruptedMessageId(record)) {
    return { id: recordMessageId, role: 'system', blocks: [{ type: 'text', text: INTERRUPTED_STATUS_TEXT }], timestamp, source: 'transcript', ...parent };
  }
  const message = asRecord(record.message);
  const editPatch = claudeEditPatch(record);
  const contentBlocks = claudeContentBlocks(message?.content);
  const decoded = editPatch ? withEditPatch(contentBlocks, editPatch) : contentBlocks;
  if (decoded.length === 0) return null;
  const injected = role === 'user' && (record.isMeta === true || record.isSynthetic === true || record.isCompactSummary === true);
  const blocks = injected
    ? (isImageSourceRecord(decoded) ? decoded : decoded.filter((b) => b.type === 'tool-result'))
    : decoded;
  if (blocks.length === 0) return null;
  const messageId = extractString(record.uuid) ?? extractString(message?.id);
  const onlyToolResults = blocks.every((b) => b.type === 'tool-result');
  return {
    id: messageId ?? fallbackId,
    role: role === 'user' ? (onlyToolResults ? 'tool' : 'user') : role,
    blocks: role === 'user' ? blocks.map(unwrapPasted) : blocks,
    timestamp, source: 'transcript', ...parent,
  };
}

// ── Codex ───────────────────────────────────────────────────────────────────

export function decodeCodexTranscriptLine(line, fallbackId) {
  const record = parseJsonObject(line);
  if (!record) return null;
  const payload = asRecord(record.payload);
  if (!payload) {
    const id = extractString(record.id) ?? fallbackId;
    return codexUnwrappedResponseItem(record, id, parseTimestamp(record.timestamp));
  }
  const timestamp = parseTimestamp(record.timestamp);
  const baseId = extractString(payload.id) ?? fallbackId;
  if (record.type === 'response_item') return codexResponseItem(payload, baseId, timestamp);
  if (record.type === 'event_msg') return codexEventMessage(payload, baseId, timestamp);
  return null;
}

const isSkillContext = (b) => b.type === 'text' && b.text.trimStart().slice(0, 7).toLowerCase() === '<skill>';
const roleOf = (r) => (r === 'assistant' ? 'assistant' : r === 'user' ? 'user' : null);

function codexUnwrappedResponseItem(record, id, timestamp) {
  if (record.type !== 'message') return codexResponseItem(record, id, timestamp);
  const role = roleOf(record.role);
  const decoded = codexTurnItemBlocks(record.content);
  const blocks = role === 'user' ? decoded.filter((b) => !isSkillContext(b)) : decoded;
  return role && blocks.length > 0 ? { id, role, blocks, timestamp, source: 'transcript' } : null;
}

function codexResponseItem(payload, id, timestamp) {
  if (payload.type === 'message') {
    const role = roleOf(payload.role);
    if (!role) return null;
    // Orca decodes these with the Claude block mapper, which knows no input_text/output_text:
    // current rollouts' response_item messages decode to nothing and the item_completed rows
    // below carry the conversation instead (so a turn is not shown twice).
    const decoded = claudeContentBlocks(payload.content);
    const blocks = role === 'user' ? decoded.filter((b) => !isSkillContext(b)) : decoded;
    return blocks.length === 0 ? null : { id, role, blocks, timestamp, source: 'transcript' };
  }
  if (payload.type === 'reasoning') {
    const text = extractString(payload.text) ?? codexSummaryText(payload.summary);
    return text ? { id, role: 'reasoning', blocks: [{ type: 'text', text }], timestamp, source: 'transcript' } : null;
  }
  if (payload.type === 'function_call' || payload.type === 'local_shell_call' || payload.type === 'custom_tool_call') {
    const name = extractString(payload.name) ?? 'tool';
    const callId = extractString(payload.call_id);
    const input = payload.arguments !== undefined ? payload.arguments : payload.input ?? payload.action ?? null;
    return { id, role: 'assistant', blocks: [{ type: 'tool-call', name, input, ...(callId ? { callId } : {}) }], timestamp, source: 'transcript' };
  }
  if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
    return { id, role: 'tool', blocks: [codexToolResult(payload.output, extractString(payload.call_id))], timestamp, source: 'transcript' };
  }
  return null;
}

function codexEventMessage(payload, id, timestamp) {
  if (payload.type === CODEX_EVENT_TURN_ABORTED) {
    return { id, role: 'system', blocks: [{ type: 'text', text: INTERRUPTED_STATUS_TEXT }], timestamp, source: 'transcript' };
  }
  if (payload.type === 'item_completed') return codexCompletedTurnItem(payload, id, timestamp);
  if (payload.type === 'user_message' || payload.type === 'agent_message') {
    const text = extractString(payload.message);
    const role = payload.type === 'user_message' ? 'user' : 'assistant';
    return text ? { id, role, blocks: [{ type: 'text', text }], timestamp, source: 'transcript' } : null;
  }
  return null;
}

function codexCompletedTurnItem(payload, fallbackId, timestamp) {
  const item = asRecord(payload.item);
  if (!item) return null;
  const id = extractString(item.id) ?? fallbackId;
  const blocks = codexTurnItemBlocks(item.content);
  if (blocks.length === 0) return null;
  if (item.type === 'UserMessage' || item.type === 'user_message') return { id, role: 'user', blocks, timestamp, source: 'transcript' };
  if (item.type === 'AgentMessage' || item.type === 'agent_message') return { id, role: 'assistant', blocks, timestamp, source: 'transcript' };
  return null;
}

function codexTurnItemBlocks(content) {
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const value of content) {
    const item = asRecord(value);
    if (!item) continue;
    if (['text', 'Text', 'input_text', 'output_text'].includes(item.type)) {
      const text = extractString(item.text);
      if (text) blocks.push({ type: 'text', text });
    } else if (['image', 'Image', 'input_image'].includes(item.type)) {
      const url = extractString(item.image_url) ?? extractString(item.url);
      if (url) blocks.push({ type: 'image-ref', url });
    } else if (item.type === 'local_image' || item.type === 'LocalImage') {
      const path = extractString(item.path);
      if (path) blocks.push({ type: 'image-ref', path });
    }
  }
  return blocks;
}

function codexToolResult(output, callId) {
  const r = asRecord(output);
  const isError = r?.success === false || r?.is_error === true;
  return {
    type: 'tool-result', output: toolResultOutput(r?.content ?? r?.output ?? output),
    ...(callId ? { callId } : {}), ...(isError ? { isError: true } : {}),
  };
}

function codexSummaryText(summary) {
  if (!Array.isArray(summary)) return null;
  const parts = [];
  for (const item of summary) { const t = extractString(asRecord(item)?.text) ?? extractString(item); if (t) parts.push(t); }
  return parts.length ? parts.join('\n') : null;
}
