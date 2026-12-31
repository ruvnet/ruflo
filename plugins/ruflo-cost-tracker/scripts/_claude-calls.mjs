// _claude-calls.mjs: count each Claude Code response once.
//
// Claude Code writes one assistant line per content block (text, thinking, each
// tool call) and repeats the whole response's usage on every one of them, so
// summing lines counts a response once per block. _ledger.mjs already
// de-duplicates by message.id + requestId; track.mjs and session.mjs use this
// helper to do the same. Each field keeps its largest value across a response's
// lines, which equals the shared value when the lines agree.

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The files that make up one session: its transcript, then those of its sub-agents, which Claude
 * Code writes to `<session>/subagents/` next to it. A response found in two of them has the same
 * key in mergeCall, so it is still counted once.
 */
export function sessionFiles(jsonlPath) {
  const dir = join(jsonlPath.replace(/\.jsonl$/, ''), 'subagents');
  const names = existsSync(dir) ? readdirSync(dir, { recursive: true }) : [];
  return [jsonlPath, ...names.filter((name) => name.endsWith('.jsonl')).map((name) => join(dir, name))];
}

export const USAGE_FIELDS = [
  'input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens',
];

// The 1-hour share of cache_creation_input_tokens, from usage.cache_creation
// (#5169). Present on the merged usage only when a line carried that split, so
// costForModel prices 1h writes at the 1h rate; without it every write is 5m.
const W1H = 'cache_creation_1h_input_tokens';
const oneHour = (u) => (u.cache_creation ? u.cache_creation.ephemeral_1h_input_tokens || 0 : undefined);

export function mergeCall(calls, m) {
  const key = `${m.message.id ?? m.uuid}|${m.requestId ?? ''}`;
  const u = m.message.usage;
  const w1 = oneHour(u);
  const prev = calls.get(key);
  if (prev) {
    for (const f of USAGE_FIELDS) prev.usage[f] = Math.max(prev.usage[f], u[f] || 0);
    if (w1 !== undefined) prev.usage[W1H] = Math.max(prev.usage[W1H] || 0, w1);
    return;
  }
  const usage = Object.fromEntries(USAGE_FIELDS.map((f) => [f, u[f] || 0]));
  if (w1 !== undefined) usage[W1H] = w1;
  calls.set(key, { model: m.message.model || 'unknown', timestamp: m.timestamp || null, usage });
}
