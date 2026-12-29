import type { On } from 'claude-code'

import { cachedFile } from '../files'
import type { GuidanceHooks } from '../guidance'
import type { ModOptions } from '../options'
import { redraw, under, type ModState } from '../state'
import { formatRoute } from './format'
import { parseRanked, rankedContext } from './ranked-context'
import { judgeRoute } from './judge'
import { judgeAndTranslate } from './judge-translate'
import { routeTask } from './route-task'
import { translatable, translatePrompt } from './translate'

export const RANKED_PATH = '.claude-flow/data/ranked-context.json'

/**
 * `prompt.submit`: hook-handler.cjs `route` in-process. The routing block
 * (and, with `routeContext`, the ranked-memory block) ride the prompt as
 * context the model reads and the user never sees: `prompt.submit` context is
 * the one injection point sec-default leaves to a person's plugins
 * (`prompt.context` is continued past the user tier).
 */
export function registerRoute(on: On, state: ModState, options: ModOptions, guidance?: GuidanceHooks) {
  const ranked = cachedFile(() => under(state, RANKED_PATH), parseRanked)

  on('prompt.submit', async ($, e, next) => {
    const text = typeof e.text === 'string' ? e.text : ''
    if (state.agentTrim.enabled) state.agentTrim.prompt = text.slice(0, 4000).toLowerCase() // agent.offer keeps a type the prompt names
    const advisory = guidance ? await guidance.prompt(text, { stat: path => $.fs.stat(path), read: path => $.fs.read(path) }) : undefined
    const context = [...(e.context ?? []), ...(advisory ? [advisory] : [])]
    state.lastEnglish = undefined // per prompt: a stale view must never reach the next prompt's matchers
    if (!state.owned.has('route')) return next(advisory ? { ...e, context } : e)
    // Both options on and a prompt worth translating: one haiku call returns the label and the English view together.
    const both = options.routeJudge && options.translatePrompts && translatable(text)
    const combined = both ? await judgeAndTranslate(req => $.model.complete(req), text) : undefined
    // Opt-in (translatePrompts, off by default): an English view of a non-Latin prompt for the word matchers only,
    // started before the judge so the two haiku calls overlap; any failure leaves the matchers on the original.
    const translating = combined ? undefined : options.translatePrompts ? translatePrompt(req => $.model.complete(req), text) : undefined
    // ADR-530: opt-in (routeJudge, off by default). One haiku label; any failure keeps the keyword route.
    const judged = combined ? combined.route : options.routeJudge ? await judgeRoute(req => $.model.complete(req), text) : undefined
    const english = combined ? combined.english : await translating
    state.lastEnglish = english
    const result = judged ?? routeTask(english ?? text)
    state.lastRoute = result
    state.routed++

    const blocks: string[] = []
    if (options.routeContext) {
      const read = await ranked({ stat: path => $.fs.stat(path), read: path => $.fs.read(path) })
      // The English view first (the stored memory is English); the original when it finds nothing or there is none.
      const context = read.kind === 'ok' ? (english ? rankedContext(english, read.value) : null) ?? rankedContext(text, read.value) : null
      if (context) blocks.push(context)
    }
    blocks.push(formatRoute(text, result))
    redraw(state)

    return next({ ...e, context: [...context, blocks.join('\n')] })
  }).catch(($, e, next) => next(e)) // a broken plugin never blocks a prompt
}
