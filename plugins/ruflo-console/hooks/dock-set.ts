import { isDockColumns } from './dock-width'
import type { Host } from './host'
import { PANE_ID, rowsOf, type State } from './state'

/** `/ruflo width <40-400|auto>`: keeps the width (the caller stores it), and re-opens an open pane at it. False when `arg` is neither a width nor `auto`. */
export async function setDock(state: State, host: Host, persist: () => void, arg: string): Promise<boolean> {
  const value = arg === 'auto' || arg === '0' ? 0 : /^\d{1,3}$/.test(arg) ? Number(arg) : NaN

  if (value !== 0 && !isDockColumns(value)) return false
  state.dockColumns = value
  persist()
  if (state.pane.isOpen) await host.openPane({ id: PANE_ID, title: 'ruflo', rows: rowsOf(state.view), ...(value > 0 && { columns: value }) }).catch(() => undefined)

  return true
}
