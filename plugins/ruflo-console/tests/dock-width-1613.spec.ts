/**
 * #1613 (cognitum-one/ruflo-ui): the dock width is adjustable and remembered. `/ruflo width <40-400|auto>` sets it, it is stored
 * with the person's other UI choices, and comes back at the next session; RUFLO_CONSOLE_COLUMNS still wins for that session. Run with
 *   npx vitest run plugins/ruflo-console/tests/dock-width-1613.spec.ts
 */
import { describe, expect, it } from 'vitest'

import { parseRuflo } from '../hooks/commands'
import { createController } from '../hooks/controller'
import type { Host } from '../hooks/host'
import { newState, restore, storeKeyOf } from '../hooks/state'

function fakeHost() {
  const stored = new Map<string, unknown>()
  const opened: Record<string, unknown>[] = []
  const host = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'storeSet') return async (k: string, v: unknown) => void stored.set(k, v)
        if (key === 'openPane') return async (pane: Record<string, unknown>) => void opened.push(pane)
        if (key === 'after' || key === 'every') return () => ({ cancel: () => undefined })
        if (key === 'pluginRoot') return '/plugin'
        if (key === 'fs') return { read: async () => Promise.reject(new Error('ENOENT')), stat: async () => Promise.reject(new Error('ENOENT')), list: async () => Promise.reject(new Error('ENOENT')) }

        return () => Promise.resolve(undefined)
      },
    },
  ) as unknown as Host

  return { host, stored, opened }
}

describe('dock width (#1613)', () => {
  it('parses /ruflo width <n|auto>', () => {
    expect(parseRuflo('width 160')).toEqual({ kind: 'width', arg: '160' })
    expect(parseRuflo('width')).toEqual({ kind: 'width', arg: '' })
    expect(parseRuflo('width AUTO')).toEqual({ kind: 'width', arg: 'auto' })
  })

  it('restores a stored width, ignores bad ones, and lets RUFLO_CONSOLE_COLUMNS win', () => {
    const a = newState({})
    restore(a, { view: 'claims', isClosedByPerson: false, dockColumns: 160 })
    expect(a.dockColumns).toBe(160)

    for (const bad of [39, 401, 120.5, '160', null, -1]) {
      const b = newState({})
      restore(b, { dockColumns: bad })
      expect(b.dockColumns, String(bad)).toBe(0)
    }

    const env = newState({})
    env.dockColumns = 120
    restore(env, { dockColumns: 160 })
    expect(env.dockColumns).toBe(120)
  })

  it('setting a width stores it, re-opens the pane at it, and rejects out-of-range values', async () => {
    const state = newState({})
    const { host, stored, opened } = fakeHost()
    const control = createController(state, host)

    state.pane.isOpen = true
    expect(await control.setDockColumns('160')).toBe(true)
    expect(state.dockColumns).toBe(160)
    expect(stored.get(storeKeyOf(state.cwd))).toMatchObject({ dockColumns: 160 })
    expect(opened.at(-1)).toMatchObject({ columns: 160 })

    expect(await control.setDockColumns('39')).toBe(false)
    expect(await control.setDockColumns('401')).toBe(false)
    expect(await control.setDockColumns('wide')).toBe(false)
    expect(state.dockColumns).toBe(160)

    expect(await control.setDockColumns('auto')).toBe(true)
    expect(state.dockColumns).toBe(0)
    expect(JSON.stringify(stored.get(storeKeyOf(state.cwd)))).not.toContain('dockColumns')
  })
})
