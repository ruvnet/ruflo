import { describe, expect, test } from 'claude-code/testing'

import { PROJECT, type ReaderFs } from '../hooks/data/files'
import { sharedMemoryProbe } from '../hooks/data/shared-probes'
import { readSharedRecords, SHARED_PROJECT_KEYS } from '../hooks/data/shared-records'
import { readSnapshot } from '../hooks/data/snapshot'

const now = Date.parse('2026-11-30T10:00:00Z')
const fixtureDisk = () => {
  const touched = new Set<string>()
  const fs: ReaderFs = {
    read: async path => { touched.add(path); if (path.endsWith(PROJECT.tasks)) return '{"tasks":{"local-task":{"taskId":"local-task"}}}'; throw new Error('not on disk') },
    stat: async path => { touched.add(path); return undefined },
    list: async path => { touched.add(path); return [] },
  }
  return { fs, touched }
}

describe('shared Ruflo records for console snapshots', () => {
  test('uses connected records and never stats their local equivalents', async () => {
    const { fs, touched } = fixtureDisk()
    const bodies: Record<string, unknown> = {
      mission_get: { ok: true, data: { workspaceId: 'ws-fixture', missions: [{ missionId: 'msn-fixture', updatedAt: '2026-11-30T09:30:00Z', evidence: { count: 3, verified: 1 } }] } },
      task_list: { tasks: [{ taskId: 'remote-task', status: 'in_progress' }] },
      claims_list: { success: true, claims: [{ issueId: 'remote-claim', claimant: { type: 'agent', agentId: 'remote-agent' } }] },
      claims_stealable: { success: true, stealable: [{ issueId: 'remote-claim' }] },
      swarm_status: { swarmId: 'remote-swarm', agentCount: 2 },
      'hive-mind_status': { initialized: true, consensus: 'raft', workers: [{ agentId: 'remote-agent' }] },
      agent_list: { agents: [{ agentId: 'remote-agent' }] },
    }
    const reads = await readSharedRecords(async tool => ({ structuredContent: bodies[tool] }))
    const snapshot = await readSnapshot(fs, new Map(), '/fixture', null, null, now, undefined, false, reads)
    expect(snapshot.tasks.map(t => t.id)).toEqual(['remote-task'])
    expect(snapshot.claims[0]).toMatchObject({ issueId: 'remote-claim', isStealable: true })
    expect(snapshot.hive).toMatchObject({ strategy: 'raft', workers: ['remote-agent'] })
    expect(snapshot.swarm).toMatchObject({ id: 'remote-swarm', agentIds: [] })
    expect(snapshot.missions?.missions[0]).toMatchObject({ id: 'msn-fixture', evidence: { count: 3, verified: 1 } })
    expect(snapshot.missions?.observedAtMs).toBe(Date.parse('2026-11-30T09:30:00Z'))
    expect(SHARED_PROJECT_KEYS.some(key => touched.has(`/fixture/${PROJECT[key]}`))).toBe(false)
    expect(touched.has(`/fixture/${PROJECT.daemon}`)).toBe(true)
  })

  test('distinguishes a confirmed empty result from unavailable; neither falls back to local tasks', async () => {
    const { fs } = fixtureDisk()
    const reads = await readSharedRecords(async tool => {
      if (tool === 'task_list') return { structuredContent: { tasks: [] } }
      throw new Error('not connected')
    })
    const snapshot = await readSnapshot(fs, new Map(), '/fixture', null, null, now, undefined, false, reads)
    expect(snapshot.tasks).toEqual([])
    expect(snapshot.reads.tasks).toBe('ok')
    expect(snapshot.reads.missions).toBe('refused')
    const denied = await readSnapshot(fs, new Map(), '/fixture', null, null, now, undefined, false, {})
    expect(denied.tasks).toEqual([])
    expect(denied.reads.tasks).toBe('refused')
    const local = await readSnapshot(fs, new Map(), '/fixture', null, null, now)
    expect(local.tasks.map(t => t.id)).toEqual(['local-task'])
  })

  test('shared memory uses server metadata, never a local database or vector payload', async () => {
    const seen: unknown[] = []
    const list = await sharedMemoryProbe(async (tool, args) => {
      seen.push(tool, args)
      return { structuredContent: { total: 1, entries: [{ key: 'shared', namespace: 'fixture', hasEmbedding: true, embedding: [1, 2], storedAt: '2026-11-30T00:00:00Z' }] } }
    }, 'memmap')
    expect(seen).toEqual(['memory_list', { limit: 100, offset: 0 }])
    expect(JSON.parse(list.stdout)).toEqual([{ key: 'shared', namespace: 'fixture', hasEmbedding: true, createdAt: '2026-11-30T00:00:00Z' }])
    const stats = await sharedMemoryProbe(async () => ({ structuredContent: { backend: 'shared', totalEntries: 3, entriesWithEmbeddings: 2 } }), 'memory')
    expect(JSON.parse(stats.stdout)).toEqual({ backend: 'shared', entries: { total: 3, vectors: 2 } })
    expect((await sharedMemoryProbe(undefined, 'memory')).exitCode).toBe(1)
  })
})
