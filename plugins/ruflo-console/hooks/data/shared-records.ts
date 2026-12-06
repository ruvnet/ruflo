import { type ConnectedCall } from './connected-mcp'
import type { ProjectKey, Read } from './files'
import { MISSION_CONTRACT } from './missions'
import { idOf, msOf, recordOf } from './parse'
import { readTask, sharedObject, SharedError } from './shared-actions'

/** Project paths excluded from disk reads for a connected console, including on failure. */
export const SHARED_PROJECT_KEYS = ['swarm', 'pointer', 'agents', 'hiveAgents', 'tasks', 'claims', 'hive', 'activity', 'missions'] as const satisfies readonly ProjectKey[]
export type SharedKey = typeof SHARED_PROJECT_KEYS[number]
export type SharedHealth = { [key: string]: string }
export type SharedRecords = Partial<Record<SharedKey, Read>> & { health?: SharedHealth }

const rows = (value: unknown, cap: number): unknown[] | null => Array.isArray(value) ? value.slice(0, cap) : null
const asStore = (list: unknown[]): Record<string, unknown> => Object.fromEntries(list.map((row, index) => [String(index), row]))
const readOf = (value: object | null): Read => value === null ? { text: null, reason: 'refused' } : { text: JSON.stringify(value), mtimeMs: -1 }

function observationOf(reply: Record<string, unknown> | null): object | null {
  const data = recordOf(reply?.data)
  if (reply?.ok !== true || typeof data?.workspaceId !== 'string' || !Array.isArray(data.missions)) return null
  const time = (row: unknown) => msOf(recordOf(row)?.updatedAt) ?? -Infinity
  const sorted = data.missions.slice().sort((a, b) => time(b) - time(a))
  return { contract: MISSION_CONTRACT, schemaVersion: 1, missions: sorted.slice(0, 50), observedAt: recordOf(sorted[0])?.updatedAt, truncated: sorted.length > 50 }
}

function claimsOf(reply: Record<string, unknown> | null, steal: Record<string, unknown> | null): object | null {
  const claims = rows(reply?.claims, 200)
  if (reply?.success !== true || claims === null) return null
  const stealable = steal?.success === true ? rows(steal.stealable, 200) : null
  return { claims: asStore(claims), ...(stealable !== null && { stealable: Object.fromEntries(stealable.flatMap(row => {
    const id = idOf(row) ?? idOf(recordOf(row)?.issueId)
    return id === null ? [] : [[id, true]]
  })) }) }
}

export async function readSharedRecords(call: ConnectedCall | undefined, activeTaskIds: readonly string[] = []): Promise<SharedRecords> {
  const health: SharedHealth = {}
  const read = async (tool: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown> | null> => {
    try {
      return await sharedObject(call, tool, args)
    } catch (error) {
      health[tool] = error instanceof Error ? error.message : `disconnected · ${tool}`
      return null
    }
  }
  const [mission, task] = await Promise.all([read('mission_get'), read('task_list', { limit: 100 })])
  const [claim, steal] = await Promise.all([read('claims_list', { status: 'all' }), read('claims_stealable')])
  const [swarm, hive] = await Promise.all([read('swarm_status'), read('hive-mind_status')])
  const agent = await read('agent_list', { includeTerminated: true })
  const [consensus, broadcasts] = hive?.initialized === true
    ? await Promise.all([read('hive-mind_consensus', { action: 'list' }), read('hive-mind_memory', { action: 'get', key: 'broadcasts' })])
    : [null, null]
  const tasks = rows(task?.tasks, 100)
  const details = new Map<string, unknown>()
  for (const id of new Set(activeTaskIds)) {
    try {
      details.set(id, await readTask(call, id))
    } catch (error) {
      details.set(id, null)
      health.task_status = error instanceof Error ? error.message : 'disconnected · task_status'
    }
  }
  const taskRows = tasks === null && details.size === 0 ? null : [...Array.from(details.values()).filter(row => row !== null), ...(tasks ?? []).filter(row => !details.has(String(recordOf(row)?.taskId)))]
  const agents = rows(agent?.agents, 200)
  const workers = rows(hive?.workers, 200)
  const workerId = (row: unknown) => idOf(row) ?? idOf(recordOf(row)?.agentId) ?? idOf(recordOf(row)?.id)
  const mark = (tool: string, answer: unknown, empty: boolean) => {
    health[tool] ??= answer === null ? `malformed · ${tool}` : empty ? `empty · ${tool}` : 'ok'
  }
  const observed = observationOf(mission)
  const claims = claimsOf(claim, steal)
  mark('mission_get', observed, rows(recordOf(mission?.data)?.missions, 50)?.length === 0)
  mark('task_list', tasks, tasks?.length === 0)
  mark('claims_list', claims, rows(claim?.claims, 200)?.length === 0)
  mark('agent_list', agents, agents?.length === 0)
  mark('swarm_status', swarm?.status === 'no_swarm' ? swarm : idOf(swarm?.swarmId), swarm?.status === 'no_swarm')
  mark('hive-mind_status', typeof hive?.initialized === 'boolean' ? hive : null, hive?.initialized === false)
  return {
    health,
    missions: readOf(observed),
    tasks: readOf(taskRows === null ? null : { tasks: asStore(taskRows) }),
    claims: readOf(claims),
    swarm: readOf(idOf(swarm?.swarmId) === null ? null : { swarms: asStore([swarm]) }),
    agents: readOf(agents === null ? null : { agents: asStore(agents) }),
    hiveAgents: readOf(workers === null ? null : { agents: asStore(workers.flatMap(row => {
      const agentId = workerId(row)
      const worker = recordOf(row)
      return agentId === null ? [] : [{ ...worker, agentId, agentType: worker?.type }]
    })) }),
    hive: readOf(hive?.initialized === true ? { ...hive, workers: workers?.flatMap(row => workerId(row) ?? []) ?? [],
      consensusStrategy: hive.consensus, consensus: { pending: consensus?.pending, history: consensus?.recentHistory },
      sharedMemory: { broadcasts: broadcasts?.value },
    } : null),
  }
}

export async function sharedWorkflowList(call: ConnectedCall | undefined) {
  const reply = await sharedObject(call, 'workflow_list', { limit: 20 })
  if (!Array.isArray(reply.workflows)) throw new SharedError('malformed', 'workflow_list')
  return reply
}
