import type { RenderElement } from 'claude-code'
import type { ViewId } from '../state'
import { col, text, THEME, type Ctx } from './common'

const TOOLS: Partial<Record<ViewId, string[]>> = {
  overview: ['mission_get', 'task_list', 'swarm_status', 'agent_list'],
  missions: ['mission_get', 'mission_detail', 'task_list', 'task_status'],
  automate: ['task_list', 'workflow_list', 'workflow_template'],
  claims: ['claims_list', 'claims_stealable'],
  swarm: ['swarm_status', 'agent_list'],
  hive: ['hive-mind_status', 'hive-mind_consensus', 'hive-mind_memory'],
  agent: ['agent_list', 'task_list'],
  workflows: ['swarm_status', 'agent_list'],
  memory: [],
}

export function withSource(view: ViewId, render: (ctx: Ctx) => RenderElement): (ctx: Ctx) => RenderElement {
  return ctx => {
    if (!ctx.state.options.sharedMcp) return render(ctx)
    const tools = TOOLS[view]
    const label = view === 'terminal' ? 'Local · terminals, sessions and transcripts'
      : view === 'workflows' ? 'Local · Claude workflows and transcripts   /   Shared · Ruflo MCP roster'
      : view === 'adrs' || view === 'rure' ? 'Local · project files'
      : tools !== undefined ? 'Shared · connected Ruflo MCP' : null
    if (label === null) return render(ctx)
    const health = ctx.state.snapshot?.sharedHealth
    const reasons = (tools ?? []).flatMap(tool => {
      const status = health?.[tool]
      return status === undefined || status === 'ok' ? [] : [text(ctx, ` ${status}`, { color: status.startsWith('empty') ? THEME.info : THEME.warn })]
    })
    return col(ctx, [text(ctx, ` ${label}`, { dimColor: true }), ...reasons, render(ctx)], `source-${view}`)
  }
}
