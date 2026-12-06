import { type ConnectedCall, type ConnectedRun } from './connected-mcp'
import { sharedObject, SharedError } from './shared-actions'
import { recordOf } from './parse'

const memoryLimits = new Map([['namespaces', 500], ['memmap', 500], ['memory-health', 1000]])

/** The managed memory backend has metadata, not the vectors the local CLI can include. */
async function memoryList(call: ConnectedCall, cap: number): Promise<unknown[] | null> {
  const entries: unknown[] = []
  for (let offset = 0; offset < cap; ) {
    const reply = await sharedObject(call, 'memory_list', { limit: Math.min(100, cap - offset), offset })
    if (!Array.isArray(reply.entries)) throw new SharedError('malformed', 'memory_list')
    if (reply.entries.length === 0) break
    for (const raw of reply.entries.slice(0, Math.min(100, cap - offset))) {
      const row = recordOf(raw)
      if (row === null) continue
      entries.push({ key: row.key, namespace: row.namespace, size: row.size, hasEmbedding: row.hasEmbedding, accessCount: row.accessCount, createdAt: row.createdAt ?? row.storedAt, updatedAt: row.updatedAt })
    }
    offset += reply.entries.length
    if (typeof reply.total === 'number' ? offset >= reply.total : reply.entries.length < 100) break
  }
  return entries
}

/** undefined means a different probe, never "this shared probe failed; run it locally". */
export function isSharedMemoryProbe(id: string): boolean {
  return id === 'memory' || memoryLimits.has(id)
}

export async function sharedMemoryProbe(call: ConnectedCall | undefined, id: string): Promise<ConnectedRun> {
  const missing: ConnectedRun = { exitCode: 1, stdout: '', stderr: 'disconnected · Ruflo memory MCP' }
  if (call === undefined) return missing
  try {
    if (id === 'memory') {
      const stats = await sharedObject(call, 'memory_stats')
      if (typeof stats.totalEntries !== 'number') throw new SharedError('malformed', 'memory_stats')
      return { exitCode: 0, stderr: '', stdout: JSON.stringify({ backend: stats.backend, entries: { total: stats.totalEntries, vectors: stats.entriesWithEmbeddings }, oldestEntry: stats.oldestEntry, newestEntry: stats.newestEntry }) }
    }
    const cap = memoryLimits.get(id)
    const entries = cap === undefined ? null : await memoryList(call, cap)
    return entries === null ? missing : { exitCode: 0, stderr: '', stdout: JSON.stringify(entries) }
  } catch (error) {
    return { ...missing, stderr: error instanceof Error ? error.message : missing.stderr }
  }
}
