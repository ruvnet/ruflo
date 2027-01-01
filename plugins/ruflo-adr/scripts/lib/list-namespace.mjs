// list-namespace.mjs — read every row of one ruflo-adr memory namespace, or fail (#3147, #5666).
//
// Shared by verify.mjs (which proves the graph) and reindex.mjs (which removes keys that no
// longer have an ADR file). Both must see the WHOLE namespace: a partial read would certify a
// graph it never saw, or leave stale rows behind.
//
// The CLI has no cursor/offset flag. Request one more than our maximum and refuse a full
// response, since its default --limit=20 cannot prove completeness.

import { CLI_PKG } from './index-records.mjs';
import { spawnCliSync } from './ruflo-cli.mjs';

export const MAX_ROWS = 10_000;
export const READ_LIMIT = MAX_ROWS + 1;
const MAX_BUFFER = 32 * 1024 * 1024;

/**
 * @returns {{ ok: true, namespace: string, entries: Array<{ key: string }> } | { ok: false, namespace: string, error: string }}
 */
export function listNamespace(namespace, { root, timeoutMs }) {
  const r = spawnCliSync([
    CLI_PKG, 'memory', 'list',
    `--namespace=${namespace}`, '--format=json', `--limit=${READ_LIMIT}`,
  ], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', cwd: root,
    timeout: timeoutMs, maxBuffer: MAX_BUFFER,
  });
  const fail = (error) => ({ ok: false, namespace, error });
  if (r.error) return fail(`memory list failed: ${r.error.message}`);
  if (r.signal) return fail(`memory list terminated by ${r.signal}`);
  if (r.status !== 0) {
    const detail = (r.stderr || r.stdout || '').trim().slice(0, 300);
    return fail(`memory list exited ${r.status}${detail ? `: ${detail}` : ''}`);
  }
  let entries;
  try {
    entries = JSON.parse((r.stdout || '').trim());
  } catch (error) {
    return fail(`memory list returned invalid JSON: ${error.message}`);
  }
  if (!Array.isArray(entries)) return fail('memory list returned JSON other than an array');
  if (entries.length >= READ_LIMIT) {
    return fail(`memory list reached ${READ_LIMIT} rows; completeness cannot be proven`);
  }
  for (const [index, entry] of entries.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        typeof entry.key !== 'string' || !entry.key.trim()) {
      return fail(`memory list row ${index} has no valid key`);
    }
    if (entry.namespace !== undefined && entry.namespace !== namespace) {
      return fail(`memory list row ${index} belongs to ${entry.namespace}, not ${namespace}`);
    }
  }
  return { ok: true, namespace, entries };
}
