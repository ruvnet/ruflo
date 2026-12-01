import { isSharedRegistration } from './data/connected-mcp'
import { parseTemplates, parseWorkflows } from './data/automate'
import { isSharedMemoryProbe } from './data/shared-probes'
import { readMission, readTask, sharedObject } from './data/shared-actions'
import { readSharedRecords, sharedWorkflowList, type SharedRecords } from './data/shared-records'
import { idOf, msOf, plain, recordOf } from './data/parse'
import type { Host } from './host'
import { activeMission, mcOf } from './mission-control'
import type { MissionRecord } from './mission-types'
import type { State } from './state'

export function resetSharedConsole(state: State): void {
  if (!state.options.sharedMcp) return
  const mc = mcOf(state)
  mc.missions.clear()
  mc.active = null
  mc.legacy = []
  mc.legacyDismissed.clear()
  mc.last = null
  state.snapshot = null
  state.auto.workflows = null
  state.auto.templates = null
  for (const id of state.probes.keys()) if (isSharedMemoryProbe(id)) state.probes.delete(id)
}

/** Once a session sees Ruflo, losing its tools must never switch the panel back to disk. */
export async function enableConnectedMode(state: State, host: Host): Promise<void> {
  if (state.options.sharedMcp || state.isStandalone || !Object.hasOwn(host, 'sharedRuflo')) return
  const tools = await host.rufloTools().catch(() => null)
  if (tools?.servers.some(isSharedRegistration) && !state.options.sharedMcp) {
    state.options.sharedMcp = true
    resetSharedConsole(state)
  }
}

function applyMission(mission: MissionRecord, row: Record<string, unknown>): void {
  if (typeof row.state === 'string') {
    mission.sharedState = plain(row.state, 30)
    mission.cancelled = row.state === 'cancelled' || row.state === 'cancelRequested'
  }
  const entries = Array.isArray(row.evidence) ? row.evidence : null
  const verified = entries?.map(recordOf).filter(item => item?.verified === true)
  mission.verifiedEvidence = entries === null ? null : {
    count: entries.length, verified: verified?.length ?? 0,
    refs: (verified ?? []).slice(0, 12).flatMap(item => {
      const ref = [plain(item?.evidenceId, 70), plain(item?.criterionId, 70), plain(item?.artifactDigest, 80)].filter(Boolean).join(' · ')
      return ref === '' ? [] : [ref]
    }),
  }
}

/** Opening a remote mission rebuilds its plan from mission_get. Exact task tags confirm any discovered binding. */
export async function openSharedMission(state: State, host: Host, missionId: string): Promise<MissionRecord> {
  const row = await readMission(host.sharedRuflo, missionId)
  const mc = mcOf(state)
  const held = mc.missions.get(missionId)
  if (held !== undefined) {
    applyMission(held, row)
    return held
  }
  const plan = recordOf(row.plan)
  const tasks = (Array.isArray(plan?.tasks) ? plan.tasks : []).flatMap(item => {
    const node = recordOf(item)
    const id = idOf(node?.id)
    return id === null ? [] : [{
      id, title: plain(node?.title, 200), phase: 'mission', agent: 'Claude',
      requirement: plain(recordOf(node?.executor)?.requirement, 200),
      dependsOn: (Array.isArray(node?.dependsOn) ? node.dependsOn : []).flatMap(dep => idOf(dep) ?? []),
      rufloTaskId: undefined as string | undefined,
    }]
  })
  for (const task of tasks) {
    const candidates = (state.snapshot?.tasks ?? []).filter(candidate => candidate.description.startsWith(`[${missionId}/${task.id}] `))
    if (candidates.length !== 1) continue
    const detail = await readTask(host.sharedRuflo, candidates[0]!.id)
    if (Array.isArray(detail.tags) && detail.tags.includes(`mission:${missionId}`) && detail.tags.includes(`task:${task.id}`)) task.rufloTaskId = candidates[0]!.id
  }
  const mission: MissionRecord = {
    id: missionId, objective: plain(row.objective, 2000), profile: mc.profile, rigor: mc.rigor,
    tasks, acceptance: (Array.isArray(plan?.acceptance) ? plan.acceptance : []).flatMap(item => {
      const criterion = recordOf(item)
      const id = idOf(criterion?.id)
      return id === null ? [] : [{ id, check: plain(criterion?.check, 400) }]
    }),
    events: [], paused: false, cancelled: false, auto: false, createdAtMs: msOf(row.createdAt) ?? Date.now(),
  }
  applyMission(mission, row)
  return mission
}

export async function refreshSharedConsole(state: State, host: Host): Promise<SharedRecords> {
  const mission = activeMission(state)
  const shared = await readSharedRecords(host.sharedRuflo, mission?.tasks.flatMap(task => task.rufloTaskId ?? []) ?? [])
  const health = shared.health ??= {}
  if (mission !== null) {
    try {
      applyMission(mission, await readMission(host.sharedRuflo, mission.id))
    } catch (error) {
      mission.verifiedEvidence = null
      health.mission_detail = error instanceof Error ? error.message : 'disconnected · mission_get'
    }
  }
  if (state.view === 'automate' || state.auto.workflows !== null) {
    try {
      const list = await sharedWorkflowList(host.sharedRuflo)
      state.auto.workflows = parseWorkflows(JSON.stringify(list))
      health.workflow_list = state.auto.workflows?.length === 0 ? 'empty · workflow_list' : 'ok'
    } catch (error) {
      state.auto.workflows = null
      health.workflow_list = error instanceof Error ? error.message : 'disconnected · workflow_list'
    }
  }
  if (state.auto.templates !== null) {
    try {
      const list = await sharedObject(host.sharedRuflo, 'workflow_template', { action: 'list' })
      state.auto.templates = parseTemplates(JSON.stringify(list))
    } catch (error) {
      state.auto.templates = null
      health.workflow_template = error instanceof Error ? error.message : 'disconnected · workflow_template'
    }
  }
  return shared
}
