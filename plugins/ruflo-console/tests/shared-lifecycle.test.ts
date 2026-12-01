import { describe, expect, mock, test, type TestBody } from 'claude-code/testing'
import { bindSharedRuflo } from '../hooks/data/shared-broker'
import { runShared } from '../hooks/data/shared-actions'
import { PROJECT } from '../hooks/data/files'
import { SHARED_PROJECT_KEYS } from '../hooks/data/shared-records'
import { command, paneAt, PLUGIN, SESSION, textOf, worldOf } from './fixtures/world'

type Context = Parameters<TestBody>
const missionId = 'msn_0123456789abcdef01234567'
const taskId = (index: number) => `task-remote-${index}`
const NOW = '2026-12-01T00:00:00Z'
const options = { boot: false, sharedMcp: true, eventsPersist: false }
const names = ['mission_get', 'mission_create', 'mission_plan', 'mission_request_action',
  'task_list', 'task_create', 'task_status', 'task_update', 'task_complete', 'task_cancel',
  'hive-mind_status', 'swarm_status', 'claims_list', 'claims_stealable', 'workflow_list', 'workflow_status']
  .map(tool => `mcp__ruflo__${tool}`)

async function rig($: Context[0], on: Context[1], page = 'missions') {
  const remote = { live: true, deny: '', reject: '', created: false, state: 'draft', revision: 17, timeout: false, wrongReadback: false, malformed: false }
  const world = worldOf(on, Object.fromEntries(SHARED_PROJECT_KEYS.map(key => [PROJECT[key], '{}'])), { toolNames: () => remote.live ? names : [] })
  const clock = mock.clock(on)
  const requests: { server: string; tool: string; args: Record<string, unknown> }[] = []
  const tasks = new Map<string, Record<string, unknown>>()
  const diskWrites: string[] = []
  let plan: unknown = null
  let verified = false
  let running = false
  const finish = (id: string) => {
    tasks.set(id, { ...tasks.get(id), taskId: id, status: 'completed', completedAt: NOW, result: { summary: 'mock receipt', evidence: ['mock.log'] } })
    return tasks.get(id)
  }

  on('tool.check', ($, event) => ({ decision: event.tool === `mcp__ruflo__${remote.deny}` ? 'deny' : 'allow', reason: 'fixture policy' }))
  on('fs.write', ($, event) => { diskWrites.push(event.path); return { deny: 'writes withheld by fixture' } })
  const call = async (event: { server: string; tool: string; args: Record<string, unknown> }) => {
    const { server, tool, args } = event
    requests.push({ server, tool, args })
    const answer = (value: unknown) => ({ value: { isError: false, content: [{ type: 'text', text: JSON.stringify(value) }] } })
    switch (tool) {
      case 'mission_get':
        return answer(args.missionId === undefined
          ? { ok: true, data: { workspaceId: 'mock-workspace', missions: remote.created ? [{ missionId, state: remote.state, revision: remote.revision, updatedAt: NOW }] : [] } }
          : { ok: true, data: { record: { missionId, revision: remote.revision, state: remote.state, objective: 'Add a color toggle', createdAt: NOW }, plan, evidence: verified ? [{ verified: true, evidenceId: 'evidence-remote-1' }] : [] } })
      case 'mission_create':
        remote.created = true
        return answer({ ok: true, data: { missionId, revision: remote.revision, state: remote.state } })
      case 'mission_plan':
        plan = args.plan
        remote.state = 'planned'
        return answer({ ok: true, data: { missionId, revision: ++remote.revision, planDigest: 'mock-plan', state: remote.state } })
      case 'mission_request_action':
        remote.state = 'cancelled'
        return answer({ ok: true, data: { missionId, revision: ++remote.revision, state: remote.state } })
      case 'task_list':
        return answer({ tasks: [...tasks.values()].map(({ result, tags, ...row }) => row) })
      case 'task_create': {
        const id = taskId(tasks.size + 1)
        tasks.set(id, { taskId: id, ...args, status: 'pending' })
        if (remote.timeout) return new Promise<never>(() => undefined)
        return answer({ taskId: id, status: 'pending' })
      }
      case 'task_status':
        if (remote.reject === 'not_found') return answer({ taskId: args.taskId, status: 'not_found', error: 'Task not found' })
        if (remote.malformed) return answer({ status: 'pending' })
        return answer(remote.wrongReadback && running
          ? { ...tasks.get(String(args.taskId)), status: 'pending' }
          : tasks.get(String(args.taskId)) ?? { status: 'not_found' })
      case 'task_update':
        if (remote.reject === 'update') return answer({ success: false, error: 'fixture update failure' })
        running = true
        tasks.set(String(args.taskId), { ...tasks.get(String(args.taskId)), status: args.status })
        return answer({ success: true, taskId: args.taskId, status: args.status })
      case 'task_complete':
        return answer(finish(String(args.taskId)))
      case 'task_cancel':
        tasks.set(String(args.taskId), { ...tasks.get(String(args.taskId)), status: 'cancelled' })
        return answer({ taskId: args.taskId, status: 'cancelled' })
      case 'workflow_list': return answer({ workflows: [] })
      case 'claims_list': return answer({ success: true, claims: [] })
      case 'claims_stealable': return answer({ success: true, stealable: [] })
      case 'swarm_status': return answer({ status: 'no_swarm' })
      case 'hive-mind_status': return answer({ initialized: false })
      default: return answer({ agents: [] })
    }
  }
  on('mcp.call', ($, event) => call(event))

  await $.session.start(SESSION)
  await $.command.run(command(page))
  const pane = await $.ui.mount({ ...paneAt(150), surface: 'terminal', plugin: PLUGIN })
  const settle = async () => {
    for (let i = 0; i < 8; i++) {
      await clock.advance(5)
      await pane.drawn()
    }
  }
  const makeMission = async () => {
    await pane.input({ key: 'mc-goal', text: 'Add a color toggle', kind: 'submit' })
    await pane.press({ key: 'mc-create' })
    expect(requests.some(call => call.tool === 'mission_create')).toBe(false)
    await $.command.run(command('yes'))
    await settle()
    expect(remote.state).toBe('planned')
    expect(tasks.size).toBeGreaterThan(0)
  }
  const assertNoFallback = () => {
    const paths = [...world.reads, ...world.stats, ...diskWrites]
    expect(paths.some(path => SHARED_PROJECT_KEYS.some(key => path.endsWith(PROJECT[key])) || path.endsWith('/mission-ledger.json'))).toBe(false)
    expect(world.runs.filter(argv => argv.includes('exec') && argv.includes('mcp') && !argv.some(arg => arg.startsWith('aidefence_')))).toEqual([])
    expect(diskWrites).toEqual([])
  }
  return { world, requests, tasks, remote, clock, pane, call, settle, makeMission, assertNoFallback, verify: () => { verified = true } }
}

describe('connected console task lifecycle', () => {
  test('mission create, same IDs, confirmed dispatch tick, MCP completion and independent verification', { timeoutMs: 30_000, options }, async ($, on) => {
    const { world, requests, tasks, pane, call, settle, makeMission, assertNoFallback, verify } = await rig($, on)
    await makeMission()
    expect(requests.find(call => call.tool === 'mission_plan')?.args.expectedRevision).toBe(17)
    expect([...new Set(requests.filter(call => call.tool === 'task_status').map(call => call.args.taskId))]).toEqual([...tasks.keys()])
    await settle()
    await pane.press({ key: 'mc-next' })
    expect(world.prompts).toHaveLength(0)
    const start = requests.length
    await $.command.run(command('yes'))
    await settle()
    expect(requests.slice(start, start + 3).map(call => [call.server, call.tool, call.args.taskId])).toEqual([
      ['ruflo', 'task_status', taskId(1)], ['ruflo', 'task_update', taskId(1)], ['ruflo', 'task_status', taskId(1)],
    ])
    expect(world.prompts).toHaveLength(1)
    expect(world.prompts[0]).toContain(`mcp__ruflo__task_complete with taskId "${taskId(1)}"`)
    await call({ server: 'ruflo', tool: 'task_complete', args: { taskId: taskId(1), result: { summary: 'mock receipt', evidence: ['mock.log'] } } })
    await $.turn.complete({ answer: 'finished', durationMs: 5, isAborted: false, turnId: 'fixture-turn', reason: 'answer' } as never)
    await settle()
    await pane.press({ key: 'mc-tab-evidence' })
    let evidence = textOf(await pane.drawn())
    expect(evidence).toContain('mock receipt')
    expect(evidence).toContain('mock.log')
    expect(evidence).toContain('Recorded task completion')
    expect(evidence).toContain('0/0 from mission_get')
    verify()
    await pane.press({ key: 'refresh' })
    await settle()
    evidence = textOf(await pane.drawn())
    expect(evidence).toContain('1/1 from mission_get')
    expect(evidence).toContain('evidence-remote-1')
    assertNoFallback()
    await pane.unmount()
  })

  for (const failure of ['denied', 'not_found', 'update', 'wrong read-back', 'malformed', 'disconnected']) {
    test(`${failure} between confirmation and dispatch sends zero prompts`, { timeoutMs: 30_000, options }, async ($, on) => {
      const { remote, world, pane, settle, makeMission, assertNoFallback } = await rig($, on)
      await makeMission()
      await pane.press({ key: 'mc-next' })
      if (failure === 'denied') remote.deny = 'task_update'
      else if (failure === 'disconnected') remote.live = false
      else if (failure === 'wrong read-back') remote.wrongReadback = true
      else if (failure === 'malformed') remote.malformed = true
      else remote.reject = failure
      await $.command.run(command('yes'))
      await settle()
      expect(world.prompts).toHaveLength(0)
      expect(textOf(await pane.drawn())).toContain(failure === 'update' ? 'fixture update failure' : failure === 'wrong read-back' ? 'unconfirmed' : failure)
      assertNoFallback()
      await pane.unmount()
    })
  }

  test('Task Board create binds the server-issued task ID and reads it back', { timeoutMs: 30_000, options }, async ($, on) => {
    const { pane, requests, assertNoFallback } = await rig($, on, 'automate')
    await $.command.run(command('run auto-task-new verify shared task'))
    expect(requests.filter(call => call.tool === 'task_create')).toHaveLength(0)
    await $.command.run(command('yes'))
    expect(requests.filter(call => call.tool === 'task_create')).toHaveLength(1)
    expect(requests.find(call => call.tool === 'task_status')?.args).toEqual({ taskId: taskId(1) })
    expect(textOf(await pane.drawn())).toContain('verify shared task')
    assertNoFallback()
    await pane.unmount()
  })

  test('Task Board timeout displays outcome unknown and submits exactly once', { timeoutMs: 30_000, options }, async ($, on) => {
    const { remote, pane, tasks, requests, clock, assertNoFallback } = await rig($, on, 'automate')
    remote.timeout = true
    await $.command.run(command('run auto-task-new timeout test'))
    const confirmed = $.command.run(command('yes'))
    await clock.advance(60_010)
    await confirmed
    expect(requests.filter(call => call.tool === 'task_create')).toHaveLength(1)
    expect(tasks.size).toBe(1)
    expect(textOf(await pane.drawn())).toContain('unknown_outcome')
    expect(textOf(await pane.drawn())).toContain('outcome unknown')
    assertNoFallback()
    await pane.unmount()
  })

  test('Mission task timeout preserves confirmed mission and makes no second task create', { timeoutMs: 30_000, options }, async ($, on) => {
    const { remote, pane, tasks, requests, clock, settle, assertNoFallback } = await rig($, on)
    remote.timeout = true
    await pane.input({ key: 'mc-goal', text: 'Add a color toggle', kind: 'submit' })
    await pane.press({ key: 'mc-create' })
    await $.command.run(command('yes'))
    await settle()
    expect(remote.state).toBe('planned')
    await clock.advance(60_010)
    await settle()
    const screen = textOf(await pane.drawn())
    expect(screen).toContain('outcome unknown')
    expect(screen).toContain(missionId)
    expect(requests.filter(call => call.tool === 'task_create')).toHaveLength(1)
    expect(tasks.size).toBe(1)
    assertNoFallback()
    await pane.unmount()
  })

  test('auto-discovers the connection and keeps shared mode after losing the server', { timeoutMs: 30_000, options: { boot: false, eventsPersist: false } }, async ($, on) => {
    const { remote, pane, requests, settle, assertNoFallback } = await rig($, on, 'automate')
    remote.live = false
    await pane.press({ key: 'refresh' })
    await settle()
    await $.command.run(command('run auto-task-new forbidden fallback'))
    await $.command.run(command('yes'))
    expect(requests.some(call => call.tool === 'task_create')).toBe(false)
    expect(textOf(await pane.drawn())).toContain('disconnected')
    assertNoFallback()
    await pane.unmount()
  })

  test('Mission cancellation reads the current revision and reads back every affected record', { timeoutMs: 30_000, options }, async ($, on) => {
    const { remote, requests, pane, tasks, makeMission, settle, assertNoFallback } = await rig($, on)
    await makeMission()
    remote.revision = 42
    await pane.press({ key: 'mc-cancel' })
    await $.command.run(command('yes'))
    await settle()
    const at = requests.findIndex(call => call.tool === 'mission_request_action')
    expect(requests.slice(at - 1, at + 2).map(call => call.tool)).toEqual(['mission_get', 'mission_request_action', 'mission_get'])
    expect(requests[at]?.args.expectedRevision).toBe(42)
    expect([...tasks.values()].every(task => task.status === 'cancelled')).toBe(true)
    expect(requests.filter(call => call.tool === 'task_cancel')).toHaveLength(tasks.size)
    assertNoFallback()
    await pane.unmount()
  })
})

describe('connected shared action contracts', () => {
  test('claims, workflows and Hive only report confirmed changes', async () => {
    const fixtures = [
      { write: 'claims_claim', args: { issueId: 'issue-1', claimant: 'agent:agent-1:coder' }, replies: [{ success: true }, { success: true, claims: [{ issueId: 'issue-1', claimant: { agentId: 'agent-1' } }] }], read: 'claims_list' },
      { write: 'claims_release', args: { issueId: 'issue-1' }, replies: [{ success: true }, { success: true, claims: [] }], read: 'claims_list' },
      { write: 'claims_status', args: { issueId: 'issue-1', status: 'paused' }, replies: [{ success: true }, { success: true, claims: [{ issueId: 'issue-1', status: 'paused' }] }], read: 'claims_list' },
      { write: 'claims_handoff', args: { issueId: 'issue-1', to: 'agent:agent-2:coder' }, replies: [{ success: true }, { success: true, claims: [{ issueId: 'issue-1', handoffTo: { agentId: 'agent-2' } }] }], read: 'claims_list' },
      { write: 'claims_steal', args: { issueId: 'issue-1', stealer: 'agent:agent-2:coder' }, replies: [{ success: true }, { success: true, claims: [{ issueId: 'issue-1', claimant: { agentId: 'agent-2' } }] }], read: 'claims_list' },
      { write: 'workflow_create', args: { name: 'fixture' }, replies: [{ workflowId: 'wf-1', status: 'ready' }, { workflowId: 'wf-1', status: 'ready' }], read: 'workflow_status' },
      ...[['workflow_pause', 'paused'], ['workflow_resume', 'running'], ['workflow_cancel', 'failed'], ['workflow_execute', 'completed']].map(([write, status]) => ({
        write: write!, args: { workflowId: 'wf-1' }, replies: [{ workflowId: 'wf-1', status }, { workflowId: 'wf-1', status }], read: 'workflow_status',
      })),
      { write: 'workflow_template', args: { action: 'create' }, replies: [{ workflowId: 'wf-1' }, { workflowId: 'wf-1', status: 'ready' }], read: 'workflow_status' },
      { write: 'swarm_shutdown', args: { swarmId: 'swarm-1' }, replies: [{ success: true, swarmId: 'swarm-1' }, { swarmId: 'swarm-1', status: 'terminated' }], read: 'swarm_status' },
      { write: 'hive-mind_spawn', args: { count: 1 }, replies: [{ success: true, workers: [{ agentId: 'agent-1' }] }, { initialized: true, workers: [{ id: 'agent-1' }] }], read: 'hive-mind_status' },
      { write: 'hive-mind_broadcast', args: { message: 'mock' }, replies: [{ success: true, messageId: 'msg-1' }, { value: [{ messageId: 'msg-1' }] }], read: 'hive-mind_memory' },
      { write: 'hive-mind_consensus', args: { action: 'vote', proposalId: 'prop-1', vote: true }, replies: [{ proposalId: 'prop-1' }, { proposalId: 'prop-1' }], read: 'hive-mind_consensus' },
      { write: 'memory_delete', args: { namespace: 'fixture', key: 'k' }, replies: [{ success: true }, { found: false }], read: 'memory_retrieve' },
      { write: 'memory_store', args: { namespace: 'fixture', key: 'k', value: '{"ready":true}' }, replies: [{ success: true }, { found: true, value: { ready: true } }], read: 'memory_retrieve' },
      { write: 'agent_terminate', args: { agentId: 'agent-1' }, replies: [{ agentId: 'agent-1', success: true }, { agentId: 'agent-1', status: 'terminated' }], read: 'agent_status' },
    ]
    for (const fixture of fixtures) {
      const calls: string[] = []
      const reply = await runShared(async tool => {
        calls.push(tool)
        return { structuredContent: fixture.replies[calls.length - 1] }
      }, { tool: fixture.write, args: fixture.args }, false)
      expect(calls).toEqual([fixture.write, fixture.read])
      expect(reply.exitCode).toBe(0)
      let count = 0
      const bad = await runShared(async () => ({ structuredContent: count++ === 0 ? fixture.replies[0] : {} }), { tool: fixture.write, args: fixture.args }, false)
      expect(bad.stderr).toContain('unconfirmed')
    }
  })

  test('discovers split tools, enforces host permission, and never reroutes a pinned task', async () => {
    let listed = [
      'mcp__ruflo__task_status', 'mcp__ruflo__task_create', 'mcp__ruflo-ops__task_status',
      'mcp__ruflo-ops__agent_list', 'mcp__ruflo-ops__agent_status', 'mcp__ruflo_memory__memory_list',
    ]
    const seen: string[] = []
    const broker = bindSharedRuflo({
      names: async () => listed,
      check: async tool => ({ decision: tool.endsWith('task_create') ? 'deny' : 'allow' }),
      call: async (server, tool) => { seen.push(`${server}:${tool}`); return { structuredContent: {} } },
      after: () => ({ cancel: () => undefined }),
    })
    await broker.sharedRuflo('memory_list', {})
    await broker.sharedRuflo('agent_list', {})
    await broker.sharedRuflo('task_status', { taskId: taskId(1) })
    expect((await runShared(broker.sharedRuflo, { tool: 'task_create', args: {} }, false)).stderr).toContain('denied')
    expect((await runShared(broker.sharedRuflo, { tool: 'workflow_pause', args: {} }, false)).stderr).toContain('unsupported')
    listed = ['mcp__ruflo-ops__task_status']
    expect((await runShared(broker.sharedRuflo, { tool: 'task_status', args: {} }, true)).stderr).toContain('disconnected')
    const localFile = await runShared(broker.sharedRuflo, { tool: 'workflow_validate', args: { file: 'local.json' } }, true)
    expect(localFile.stderr).toContain('unsupported')
    const hiveInit = await runShared(broker.sharedRuflo, { tool: 'hive-mind_init', args: {} }, false)
    expect(hiveInit.stderr).toContain('unsupported')
    expect(seen).toEqual(['ruflo-memory:memory_list', 'ruflo-ops:agent_list', 'ruflo:task_status'])
  })
})
