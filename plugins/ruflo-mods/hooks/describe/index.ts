import type { On } from 'claude-code'

import type { ModState } from '../state'
import { withHint, withLanguageHint } from './hints'

/**
 * `tool.describe` (ADR-451): adds one static usage hint to the description of
 * a few ruflo MCP tools, once per tool per session. Off unless the
 * `toolHints` option is on. It only appends text: placement (`isDeferred`)
 * and the engine's own description are kept, and a tool not in the hint
 * table, or from any other server, is left exactly as it came.
 */
export function registerDescribe(on: On, state: ModState) {
  state.toolHints.enabled = true

  on('tool.describe', { tool: /^mcp__(?:plugin_ruflo-core_ruflo|claude-flow|ruflo)__/ }, async (_$, e, next) => {
    const result = await next(e)
    const description = withHint(e.tool, result.description)
    if (description === result.description || typeof description !== 'string') return result
    state.toolHints.described.add(e.tool)
    return { ...result, description }
  })
}

/**
 * `tool.describe` for `translatePrompts`: tells the model to write the task of ruflo's keyword routers
 * (`hooks_model-route`, `hooks_route`) in English. Same rules as the hints above: static text, appended once,
 * placement kept, every other tool left exactly as it came.
 */
export function registerLanguageHints(on: On) {
  on('tool.describe', { tool: /^mcp__(?:plugin_ruflo-core_ruflo|claude-flow|ruflo)__hooks_(?:model-route|route)$/ }, async (_$, e, next) => {
    const result = await next(e)
    const description = withLanguageHint(e.tool, result.description)
    return description === result.description || typeof description !== 'string' ? result : { ...result, description }
  })
}
