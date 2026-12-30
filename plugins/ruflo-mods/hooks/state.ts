import type { BudgetLevel } from './cost/budget'
import type { ToastInput } from './toast/policy'
import type { EditRecord } from './learn/insights'
import { guidanceState, type GuidanceState } from './guidance/observations'
import type { Ownable } from './ownership'
import { rollupState, type RollupState } from './rollup'
import { ledgerLines } from './rollup/record'
import { groundingLine, groundingState, type GroundingState } from './grounding'
import { probeLine, probeState, type ProbeState } from './probe'
import { loopLine, loopSegment, loopState, type LoopState } from './loop/status'
import { snapshotLine, snapshotState, type SnapshotState } from './compact-snapshot/snapshot'
import type { RouteResult } from './route/route-task'
import { writeWithoutLinks, type WriteHost } from './files'
import { watchReport, watchState, type WatchState } from './watch'
import { createDelegateState, type ContextDelegateState } from './context-delegate/stats'

/**
 * What the mod knows during one process, shared by its features. In memory
 * only: it dies with the process, as the classic handshake variable does. A
 * hot reload re-runs `register` and `session.start`, which rebuild it; the
 * only state that would matter across a reload (pending edit records) is
 * written at every turn end, so a reload loses at most one turn's records.
 */
export type ModState = {
  /** The session's project root, where the classic helpers keep their files. */
  root: string
  owned: ReadonlySet<Ownable>
  /** Whether ruflo's own parts are shown (off where the ruflo statusLine helper runs). */
  statusLine: boolean
  lastRoute?: RouteResult
  /** This prompt's English view (`translatePrompts`), for the word matchers only; undefined when off, Latin or failed. */
  lastEnglish?: string
  routed: number
  tightened: number
  observed: number
  edits: EditRecord[]
  guidance: GuidanceState
  editCount: number
  policy: 'none' | 'observe' | 'enforce' | 'unreadable'
  /** The research run (marker startedAt) whose first web call was already put to the person. */
  researchAsked?: string
  budget: { level: BudgetLevel; usd?: number; limit?: number }
  /** `tool.describe` hints (ADR-451): whether the feature is on and which tools it described. */
  toolHints: { enabled: boolean; described: Set<string> }
  /** `agent.offer` trim (ADR-451): whether it is on, the types it hid, and the latest prompt (lower case). */
  agentTrim: { enabled: boolean; hidden: Set<string>; prompt: string; ledger?: Promise<Record<string, number>> }
  /** Spawns given a model by `agentModels`, and how many types it names (0: off). */
  agentModels: { routed: number; types: number }
  /** `session.receive`/`session.send` screen (ADR-451): whether it is on, deliveries consumed, sends refused. */
  delivery: { enabled: boolean; consumed: number; blocked: number }
  /** The ruRE offer (ADR-498): whether it is on, whether the session has a ruRE tool, files waiting for the turn's end, files already offered, and how many were. */
  rureOffer: { enabled: boolean; available: boolean; pending: string[]; offered: Set<string>; shown: number }
  /** `session.compact` carry (ADR-451 item 7): whether it is on and how many compactions carried a block. */
  compact: { enabled: boolean; carried: number }
  /** Pre-compaction snapshot and one-shot reload (ADR-505): on unless the compactSnapshot option is false. */
  snapshot: SnapshotState
  /** Capability probe (ADR-451 item 5): engine version and which registered events fired. */
  probe: ProbeState
  /** Optional ruvnet-brain status (ADR-487): detect-only, off unless the grounding option is on. */
  grounding: GroundingState
  /** Session rollup (ADR-451 item 6): counters for the `$.store` ledger written at session end. */
  rollup: RollupState
  /** The verified-outcome learning loop (#4581, ADR-502): off unless the learningLoop option is on. */
  loop: LoopState
  /** Watchers (ADR-548): off unless the watchers option is on. */
  watch: WatchState
  /** Automatic context delegation (ADR-522): off unless the contextDelegation option is observe or enforce. */
  contextDelegate: ContextDelegateState
  /** Other mods' status segments, by id (`$.ruflo.segment`). */
  segments: Map<string, string>
  /**
   * Draws the status line. Installed by the `engine.create` step from the `$`
   * beneath; a refused `ui.status` is swallowed, never failing a hook.
   */
  draw: (text: string | undefined) => void
  /** Says a toast through the shared policy (ADR-477). Installed by `engine.create`; never rejects; a no-op until then. */
  say: (input: ToastInput) => Promise<void>
}

export function createState(): ModState {
  return {
    root: '.',
    owned: new Set(),
    statusLine: false,
    routed: 0,
    tightened: 0,
    observed: 0,
    edits: [],
    guidance: guidanceState(),
    editCount: 0,
    policy: 'none',
    budget: { level: 'OK' },
    toolHints: { enabled: false, described: new Set() },
    agentTrim: { enabled: false, hidden: new Set(), prompt: '' },
    agentModels: { routed: 0, types: 0 },
    delivery: { enabled: false, consumed: 0, blocked: 0 },
    compact: { enabled: false, carried: 0 },
    snapshot: snapshotState(),
    rureOffer: { enabled: false, available: false, pending: [], offered: new Set(), shown: 0 },
    probe: probeState(),
    grounding: groundingState(),
    rollup: rollupState(),
    loop: loopState(),
    watch: watchState(),
    contextDelegate: createDelegateState(),
    segments: new Map(),
    draw: () => undefined,
    say: async () => undefined,
  }
}

/** A path under the session's project root. */
export const under = (s: ModState, relative: string) => `${s.root}/${relative}`

/**
 * The one writer for every file the mod keeps under the project (#4746): a
 * `(path, text)` write of an absolute path under the session's root that
 * refuses (rejects, writing nothing) when a link stands anywhere on the way,
 * `.claude-flow` itself included, or when the path leaves the root. Appends
 * are read-then-rewrite, so they go through here too. The hook builds `fs`
 * from `$.fs.stat` / `$.fs.write` spelled at the call site; the root is read
 * at write time, as `session.start` sets it.
 */
export const projectWrite =
  (fs: WriteHost, s: ModState) =>
  (path: string, text: string): Promise<void> =>
    writeWithoutLinks(fs, s.root, path, text)

export const MAX_SEGMENTS = 8
export const MAX_SEGMENT_CHARS = 48
const SEGMENT_ID = /^[A-Za-z0-9_-]{1,32}$/

/**
 * Sets or clears one segment. Untrusted input: the id must be a short token,
 * the text loses control and bidi-override characters, collapses whitespace
 * and is cut to 48 characters. Throws (the caller's call rejects) on a bad id
 * or a new id past the cap.
 */
export function setSegment(s: ModState, input: unknown): void {
  const { id, text } = (input ?? {}) as { id?: unknown; text?: unknown }
  if (typeof id !== 'string' || !SEGMENT_ID.test(id)) throw new Error('ruflo.segment: id must be 1-32 of [A-Za-z0-9_-]')
  if (text !== null && typeof text !== 'string') throw new Error('ruflo.segment: text must be a string or null')
  const clean =
    text === null
      ? ''
      : text
          .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
          .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
  if (!clean) {
    s.segments.delete(id)
    return
  }
  if (!s.segments.has(id) && s.segments.size >= MAX_SEGMENTS) throw new Error(`ruflo.segment: at most ${MAX_SEGMENTS} segments`)
  s.segments.set(id, clean.length > MAX_SEGMENT_CHARS ? `${clean.slice(0, MAX_SEGMENT_CHARS - 1)}…` : clean)
}

/** Segments as shown: sorted by id. */
export const sortedSegments = (s: ModState) => [...s.segments].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

/**
 * The one status line: ruflo's own parts (when shown), then segments; or
 * undefined (clears the line) when there is nothing to show. Only measured
 * facts: a route that did not match says so, nothing is estimated.
 */
export function statusText(s: ModState): string | undefined {
  const parts: string[] = []
  if (s.statusLine) {
    if (s.lastRoute) {
      const pct = Math.round(s.lastRoute.confidence * 100)
      parts.push(s.lastRoute.matched ? `${s.lastRoute.agent} ${pct}%` : `no route (${pct}%)`)
    }
    if (s.editCount) parts.push(`${s.editCount} edit${s.editCount === 1 ? '' : 's'}`)
    if (s.policy !== 'none') parts.push(`policy ${s.policy}`)
    if (s.tightened) parts.push(`${s.tightened} tightened`)
    if (s.budget.limit !== undefined && s.budget.level !== 'OK') parts.push(`budget ${s.budget.level}`)
    const loop = loopSegment(s.loop)
    if (loop) parts.push(loop)
  }
  for (const [, text] of sortedSegments(s)) parts.push(text)
  return parts.length ? ['ruflo', ...parts].join(' · ') : undefined
}

/** Redraws the status line from the state. */
export const redraw = (s: ModState) => s.draw(statusText(s))

/** The projection state as a short fixed phrase; `unreadable` covers a hand-written legacy or unknown mode. */
const policyWord = (p: ModState['policy']) =>
  p === 'none' ? 'none' : p === 'unreadable' ? 'unreadable (rejected: calls ask)' : `${p} (projection read)`

/** What `/ruflo-mods` prints. */
export function report(s: ModState): string {
  const route = s.lastRoute
    ? `${s.lastRoute.agent} (${(s.lastRoute.confidence * 100).toFixed(0)}%, ${s.lastRoute.matched ? 'matched' : 'no match'})`
    : 'none yet'
  const budget =
    s.budget.limit === undefined
      ? 'off (set the costBudgetUsd option, or .claude-flow/cost/budget.json with costLedger on)'
      : `${s.budget.level}: $${(s.budget.usd ?? 0).toFixed(2)} of $${s.budget.limit.toFixed(2)}`
  const segments = sortedSegments(s).map(([id]) => id)
  return [
    'ruflo mods (ADR-404)',
    `  owns:        ${[...s.owned].join(', ') || 'nothing (classic hooks keep every event)'}`,
    `  routed:      ${s.routed} prompt(s); last ${route}`,
    `  edits:       ${s.editCount} recorded, ${s.edits.length} pending write`,
    `  policy:      ${policyWord(s.policy)}; ${s.tightened} call(s) tightened, ${s.observed} observed`,
    `  budget:      ${budget}`,
    `  tool hints:  ${s.toolHints.enabled ? `${s.toolHints.described.size} tool(s) described` : 'off (set the toolHints option)'}`,
    `  agent trim:  ${s.agentTrim.enabled ? `${s.agentTrim.hidden.size} type(s) hidden` : 'off (set the agentTrim option)'}`,
    `  agent models: ${s.agentModels.types > 0 ? `${s.agentModels.types} type(s), ${s.agentModels.routed} spawn(s) given a model` : 'off (set the agentModels option)'}`,
    `  delivery:    ${s.delivery.enabled ? `${s.delivery.consumed} dropped, ${s.delivery.blocked} refused` : 'off (set the deliveryScreen option)'}`,
    `  compact:     ${s.compact.enabled ? `${s.compact.carried} compaction(s) carried a block` : 'off (set the compactCarry option)'}`,
    `  snapshot:    ${snapshotLine(s.snapshot)}`,
    `  probe:       ${probeLine(s.probe)}`,
    `  grounding:   ${groundingLine(s.grounding)}`,
    `  sessions:    ${s.rollup.enabled ? ledgerLines(s.rollup.recent).join('\n               ') : 'off (set the sessionRollup option)'}`,
    `  loop:        ${loopLine(s.loop)}`,
    `  watchers:    ${watchReport(s.watch)}`,
    `  segments:    ${segments.join(', ') || 'none'}`,
    `  guidance:    ${s.guidance.status}; ${s.guidance.saved} unverified observation(s), ${s.guidance.pending.length} pending, ${s.guidance.dropped} dropped`,
  ]
    .concat(s.guidance.idsDropped + (s.guidance.active?.idsDropped ?? 0) > 0 ? [`               ${s.guidance.idsDropped + (s.guidance.active?.idsDropped ?? 0)} tool id(s) past the 256 cap not counted`] : [])
    .join('\n')
}
