import { connectedResult, mcpExecOf, type ConnectedCall, type ConnectedRun, type Invocation } from './connected-mcp'
import { idOf, plain, recordOf } from './parse'

const READS = new Set(`mission_get mission_events task_list task_status claims_list claims_stealable
  swarm_status hive-mind_status agent_list agent_status agent_logs memory_list memory_stats memory_search
  memory_retrieve memory_search_unified memory_detailed-stats memory_bridge_status memory_compress
  agentdb_health agentdb_controllers agentdb_pattern-search agentdb_pattern-list agentdb_hierarchical-get agentdb_hierarchical-recall agentdb_graph-query
  agentdb_context-synthesize agentdb_semantic-route agentdb_graph-pathfinder embeddings_status embeddings_generate
  embeddings_compare embeddings_search embeddings_rabitq_status embeddings_rabitq_search
  workflow_list workflow_status`.split(/\s+/))
const WRITES = new Set(`mission_create mission_plan mission_request_action task_create task_update task_complete
  task_assign task_cancel task_retry claims_claim claims_release claims_handoff claims_status claims_steal
  swarm_init swarm_shutdown hive-mind_spawn hive-mind_broadcast agent_spawn agent_terminate memory_store memory_delete
  agentdb_hierarchical-store agentdb_pattern-store workflow_create workflow_execute workflow_pause workflow_resume workflow_cancel`.split(/\s+/))

export function isSharedTool(tool: string): boolean {
  return /^(mission|task|claims|swarm|hive-mind|agent|memory|agentdb|embeddings|workflow|autopilot)_/.test(tool)
}

export function isSharedWrite(tool: string, args: Record<string, unknown>): boolean {
  return WRITES.has(tool) || (tool === 'memory_cleanup' && args.dryRun === false) || (tool === 'workflow_template' && ['save', 'create'].includes(String(args.action)))
    || (tool === 'hive-mind_consensus' && ['propose', 'vote'].includes(String(args.action)))
}

export class SharedError extends Error {
  constructor(readonly code: string, detail: string) {
    super(`${code}${code === 'unknown_outcome' ? ' (outcome unknown)' : ''} · ${detail}`)
  }
}

export function checkSharedTool(tool: string, args: Record<string, unknown>): void {
  if (isSharedWrite(tool, args) || READS.has(tool)
    || (tool === 'workflow_template' && args.action === 'list')
    || (tool === 'hive-mind_consensus' && ['list', 'status'].includes(String(args.action)))
    || (tool === 'hive-mind_memory' && args.action === 'get')
    || (tool === 'memory_cleanup' && args.dryRun === true)) return
  throw new SharedError('unsupported', tool === 'hive-mind_init' ? 'hive-mind_init is disabled in shared mode; use the existing Hive'
    : ['session_save', 'session_restore'].includes(tool) ? `${tool} snapshots or replaces local shared records; use local Claude sessions for transcripts`
    : tool === 'workflow_validate' ? 'workflow_validate expects a server-local file; no equivalent for this host’s workflow file'
    : `${tool} has no supported connected operation with equivalent scope and read-back`)
}

export async function sharedObject(call: ConnectedCall | undefined, tool: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  checkSharedTool(tool, args)
  if (call === undefined) throw new SharedError('disconnected', `Ruflo MCP · ${tool}`)
  let reply
  try {
    reply = await call(tool, args)
  } catch (error) {
    if (error instanceof SharedError) throw error
    const reason = String(error)
    const timedOut = /timeout|timed out|deadline/i.test(reason)
    const denied = /denied|forbidden|unauthorized|permission/i.test(reason)
    throw new SharedError(timedOut && isSharedWrite(tool, args) ? 'unknown_outcome' : denied ? 'denied' : 'disconnected', tool)
  }

  const data = recordOf(connectedResult({ ...reply, isError: false }))
  const code = typeof data?.code === 'string' ? data.code : ''
  const reason = plain(data?.error ?? data?.message ?? (reply.isError ? reply.content?.[0]?.text : ''), 170)
  const recordedWorkflowFailure = tool === 'workflow_execute' && data?.status === 'failed' && data.workflowId === args.workflowId
  if (reply.isError || data?.ok === false || data?.success === false || data?.status === 'not_found' || (data?.error && !recordedWorkflowFailure)) {
    const diagnosis = `${code} ${reason}`
    throw new SharedError(/timeout|timed out|deadline/i.test(diagnosis) && isSharedWrite(tool, args) ? 'unknown_outcome'
      : /denied|forbidden|unauthorized|permission|operator secret|capability token/i.test(diagnosis) ? 'denied'
      : /unsupported|unknown tool|method not found/i.test(diagnosis) ? 'unsupported'
      : /not[-_ ]found/i.test(diagnosis) ? 'not_found'
      : /disconnected|not connected|transport closed|connection|unavailable/i.test(diagnosis) ? 'disconnected'
      : 'failed', `${tool}${reason ? ` · ${reason}` : ''}`)
  }
  if (data === null) throw new SharedError(isSharedWrite(tool, args) ? 'unknown_outcome' : 'malformed', tool)
  return data
}

export async function readTask(call: ConnectedCall | undefined, taskId: string): Promise<Record<string, unknown>> {
  const row = await sharedObject(call, 'task_status', { taskId })
  if (row.taskId !== taskId || !['pending', 'in_progress', 'completed', 'failed', 'cancelled'].includes(String(row.status))) {
    throw new SharedError('malformed', `task_status did not confirm ${taskId}`)
  }
  return row
}

export async function readMission(call: ConnectedCall | undefined, missionId: string): Promise<Record<string, unknown> & { revision: number }> {
  const reply = await sharedObject(call, 'mission_get', { missionId })
  const data = recordOf(reply.data)
  const row = recordOf(data?.record)
  if (reply.ok !== true || row?.missionId !== missionId || typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 1) {
    throw new SharedError('malformed', `mission_get did not confirm ${missionId} and its revision`)
  }
  return { ...row, revision: row.revision, planDigest: recordOf(row.plan)?.digest, plan: data?.plan, evidence: data?.evidence }
}

function confirm(ok: unknown, tool: string, id: unknown): asserts ok {
  if (!ok) throw new SharedError('unconfirmed', `${tool} read-back for ${String(id ?? '(missing ID)')}`)
}

/** Every acknowledged mutation is read back in the same connected tool family. */
export async function sharedMutation(call: ConnectedCall | undefined, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const reply = await sharedObject(call, tool, args)
  const read = (name: string, input: Record<string, unknown>) => sharedObject(call, name, input)
  const returnedId = (value: unknown) => {
    const id = idOf(value)
    if (id === null) throw new SharedError('unknown_outcome', `${tool} returned no valid ID`)
    return id
  }

  try {
    if (tool.startsWith('task_')) {
      const taskId = returnedId(tool === 'task_retry' ? reply.newTaskId : reply.taskId)
      confirm(tool === 'task_create' || tool === 'task_retry' || taskId === args.taskId, tool, args.taskId)
      if (tool === 'task_update') confirm(reply.success === true && (args.status === undefined || reply.status === args.status), tool, taskId)
      const row = await readTask(call, taskId)
      const expected = tool === 'task_complete' ? 'completed' : tool === 'task_cancel' ? 'cancelled' : tool === 'task_update' ? args.status : undefined
      confirm(expected === undefined || row.status === expected, tool, taskId)
      if (tool === 'task_assign') confirm(Array.isArray(args.agentIds) && Array.isArray(row.assignedTo) && args.agentIds.every(id => (row.assignedTo as unknown[]).includes(id)), tool, taskId)
      if (args.result !== undefined) confirm(Object.entries(recordOf(args.result) ?? {}).every(([key, value]) =>
        JSON.stringify(recordOf(row.result)?.[key]) === JSON.stringify(value)), tool, taskId)
      return { ...reply, ...row }
    }
    if (tool.startsWith('mission_')) {
      const missionId = returnedId(recordOf(reply.data)?.missionId ?? args.missionId)
      confirm(reply.ok === true && (args.missionId === undefined || args.missionId === missionId), tool, missionId)
      const row = await readMission(call, missionId)
      const expected = recordOf(reply.data)
      confirm(typeof expected?.revision === 'number' && row.revision >= expected.revision, tool, missionId)
      if (tool === 'mission_plan') confirm(row.revision === expected.revision && recordOf(row.plan) !== null &&
        (row.planDigest === undefined || row.planDigest === expected.planDigest), tool, missionId)
      return { ...reply, data: { ...expected, ...row, planDigest: row.planDigest ?? expected.planDigest } }
    }
    if (tool.startsWith('claims_')) {
      const result = await read('claims_list', { status: 'all' })
      confirm(Array.isArray(result.claims), tool, args.issueId)
      const row = result.claims.map(recordOf).find(claim => claim?.issueId === args.issueId)
      const claimant = recordOf(row?.claimant)
      const target = String(args.claimant ?? args.stealer ?? args.to ?? '').split(':')[1]
      const handoff = recordOf(recordOf(row?.handoffTo) ?? recordOf(row?.handoff)?.to)
      confirm(tool === 'claims_release' ? row === undefined
        : tool === 'claims_status' ? row?.status === args.status
        : (claimant?.agentId ?? claimant?.userId) === target || (tool === 'claims_handoff' && (handoff?.agentId ?? handoff?.userId) === target), tool, args.issueId)
    } else if (tool === 'workflow_template' && args.action === 'save') {
      const result = await read('workflow_template', { action: 'list' })
      confirm(idOf(reply.templateId) !== null && Array.isArray(result.templates) && result.templates.some(row => recordOf(row)?.templateId === reply.templateId), tool, reply.templateId)
    } else if (tool.startsWith('workflow_')) {
      const workflowId = returnedId(reply.workflowId ?? args.workflowId)
      const row = await read('workflow_status', { workflowId, verbose: true })
      confirm(row.workflowId === workflowId && typeof row.status === 'string' && (reply.status === undefined || row.status === reply.status), tool, workflowId)
      if (tool === 'workflow_execute' && row.status === 'failed') throw new SharedError('failed', `workflow ${workflowId} recorded failed · ${plain(reply.error, 130)}`)
      return { ...reply, ...row }
    } else if (tool.startsWith('agent_')) {
      const agentId = returnedId(reply.agentId ?? args.agentId)
      const row = await read('agent_status', { agentId })
      confirm(row.agentId === agentId && typeof row.status === 'string' && (tool !== 'agent_terminate' || row.status === 'terminated'), tool, agentId)
    } else if (tool.startsWith('swarm_')) {
      const swarmId = returnedId(reply.swarmId ?? args.swarmId)
      const row = await read('swarm_status', { swarmId })
      confirm(row.swarmId === swarmId && row.status === (tool === 'swarm_shutdown' ? 'terminated' : 'running'), tool, swarmId)
    } else if (tool === 'hive-mind_spawn') {
      const row = await read('hive-mind_status', {})
      confirm(Array.isArray(reply.workers) && reply.workers.length > 0 && Array.isArray(row.workers) &&
        reply.workers.every(worker => {
          const id = idOf(recordOf(worker)?.agentId ?? worker)
          return id !== null && (row.workers as unknown[]).some(entry => recordOf(entry)?.id === id)
        }), tool, row.id)
    } else if (tool === 'hive-mind_broadcast') {
      const row = await read('hive-mind_memory', { action: 'get', key: 'broadcasts' })
      confirm(idOf(reply.messageId) !== null && Array.isArray(row.value) && row.value.some(item => recordOf(item)?.messageId === reply.messageId), tool, reply.messageId)
    } else if (tool === 'hive-mind_consensus') {
      const proposalId = returnedId(reply.proposalId ?? args.proposalId)
      const row = await read('hive-mind_consensus', { action: 'status', proposalId })
      confirm(row.proposalId === proposalId, tool, proposalId)
    } else if (tool === 'agentdb_hierarchical-store') {
      const id = returnedId(reply.id)
      const row = await read('agentdb_hierarchical-get', { id })
      confirm(row.found === true && recordOf(row.entry)?.id === id, tool, id)
    } else if (tool === 'agentdb_pattern-store') {
      const id = returnedId(reply.patternId)
      const row = await read('agentdb_pattern-list', { taskType: args.type ?? 'general', limit: 100 })
      confirm(Array.isArray(row.items) && row.items.some(item => String(recordOf(item)?.id) === id), tool, id)
    } else if (tool === 'memory_cleanup') {
      const row = await read(tool, { ...args, dryRun: true })
      confirm(row.dryRun === true && recordOf(row.candidates)?.expired === 0, tool, args.namespace)
    } else if (tool.startsWith('memory_')) {
      const row = await read('memory_retrieve', { key: args.key, namespace: args.namespace })
      confirm(tool === 'memory_delete' ? row.found === false : row.found === true && (row.value === args.value || JSON.stringify(row.value) === args.value), tool, args.key)
    }
  } catch (error) {
    if (error instanceof SharedError && ['unknown_outcome', 'failed'].includes(error.code)) throw error
    const id = reply.newTaskId ?? reply.taskId ?? recordOf(reply.data)?.missionId ?? reply.workflowId ?? args.issueId ?? args.key
    throw new SharedError('unconfirmed', `${tool} acknowledged${id ? ` (${plain(id, 80)})` : ''}; ${error instanceof Error ? error.message : 'read-back failed'}`)
  }
  return reply
}

const SHARED_GROUPS = new Set(['mission', 'task', 'claims', 'swarm', 'hive-mind', 'agent', 'memory', 'workflow', 'autopilot'])
const flag = (argv: readonly string[], name: string) => {
  const index = argv.indexOf(name)
  return index < 0 ? undefined : argv[index + 1]
}

/** Map the existing fixed action specs. A shared command without a mapping stays in this branch. */
export function sharedAction(argv: readonly string[], swarmId?: string): Invocation | null {
  const mcp = mcpExecOf([], argv)
  if (mcp !== null) {
    if (mcp.tool === 'session_restore' || mcp.tool === 'session_save') return { tool: mcp.tool, args: {} }
    return isSharedTool(mcp.tool) ? mcp : null
  }
  if (argv[0] === 'mcp' && argv[1] === 'exec' && argv[3] !== undefined && isSharedTool(argv[3])) {
    return { tool: 'invalid_shared_arguments', args: {} }
  }
  const [group, verb, id] = argv
  if (group === undefined || !SHARED_GROUPS.has(group)) return null
  const tool = `${group}_${verb ?? 'unknown'}`
  const f = (name: string) => flag(argv, `--${name}`)
  switch (tool) {
    case 'task_create': return { tool, args: { type: f('type'), description: f('description') } }
    case 'mission_create': return { tool, args: { objective: f('objective'), requestId: f('request-id') } }
    case 'agent_spawn': return { tool, args: { agentType: f('type'), name: f('name') } }
    case 'agent_stop': return { tool: 'agent_terminate', args: { agentId: id } }
    case 'agent_logs': return { tool, args: { agentId: f('id'), limit: Number(f('tail') ?? 20) } }
    case 'swarm_init': return { tool, args: { topology: f('topology'), maxAgents: Number(f('max-agents') ?? 8), strategy: f('strategy') } }
    case 'swarm_stop': return { tool: 'swarm_shutdown', args: { swarmId } }
    case 'hive-mind_spawn': return { tool, args: { count: Number(f('count') ?? 1) } }
    case 'hive-mind_consensus': return { tool, args: { action: 'vote', proposalId: f('proposal-id'), vote: f('vote') === 'yes', voterId: f('voter-id') } }
    case 'memory_list':
    case 'memory_search': return { tool, args: { ...(f('namespace') && { namespace: f('namespace') }), ...(verb === 'search' && { query: f('query') }), limit: Number(f('limit') ?? 50) } }
    case 'memory_retrieve':
    case 'memory_delete': return { tool, args: { key: f('key'), namespace: f('namespace') } }
    case 'memory_store': return { tool, args: { key: f('key'), value: f('value'), namespace: f('namespace') } }
    case 'memory_stats': return { tool, args: {} }
    default: return { tool, args: {} }
  }
}

export async function runShared(call: ConnectedCall | undefined, invocation: Invocation, readOnly: boolean): Promise<ConnectedRun> {
  try {
    const { tool, args } = invocation
    if (readOnly && isSharedWrite(tool, args)) throw new SharedError('denied', `${tool} requires confirmation`)
    if (tool === 'swarm_shutdown' && args.swarmId === undefined) throw new SharedError('unconfirmed', 'swarm_shutdown requires a connected swarm ID')
    const data = isSharedWrite(tool, args) ? await sharedMutation(call, tool, args) : await sharedObject(call, tool, args)
    return { exitCode: 0, stdout: `Result:\n${JSON.stringify(data)}\n`, stderr: '' }
  } catch (error) {
    return { exitCode: 1, stdout: '', stderr: error instanceof Error ? error.message : 'disconnected · Ruflo MCP' }
  }
}

/** Pin stateful reads and writes to the registration supplying the family’s read-back. */
export function sharedAnchor(tool: string): string {
  if (tool.startsWith('task_')) return 'task_status'
  if (tool.startsWith('mission_')) return 'mission_get'
  if (tool.startsWith('claims_')) return 'claims_list'
  if (tool.startsWith('agent_')) return 'agent_status'
  if (tool.startsWith('memory_') && ['memory_store', 'memory_retrieve', 'memory_delete', 'memory_list', 'memory_stats', 'memory_search'].includes(tool)) return 'memory_retrieve'
  if (tool.startsWith('swarm_')) return 'swarm_status'
  if (tool.startsWith('hive-mind_')) return 'hive-mind_status'
  if (tool.startsWith('workflow_')) return 'workflow_status'
  if (tool === 'agentdb_hierarchical-store' || tool === 'agentdb_hierarchical-get') return 'agentdb_hierarchical-get'
  if (tool === 'agentdb_pattern-store' || tool === 'agentdb_pattern-list') return 'agentdb_pattern-list'
  return tool
}
