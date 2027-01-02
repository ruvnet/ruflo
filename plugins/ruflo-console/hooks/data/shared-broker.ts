import { isSharedRegistration, qualifiedToolOf, sharedServerOf, type SharedServer, type ConnectedReply } from './connected-mcp'
import { checkSharedTool, isSharedWrite, sharedAnchor, SharedError } from './shared-actions'
import { plain } from './parse'

type Broker = {
  names: () => Promise<readonly string[]>
  check: (tool: string, args: Record<string, unknown>) => Promise<{ decision: string; reason?: string }>
  call: (server: SharedServer, tool: string, args: Record<string, unknown>) => Promise<ConnectedReply>
  after: (ms: number, fn: () => void) => { cancel: () => void }
}

export function bindSharedRuflo(host: Broker) {
  const bindings = new Map<string, SharedServer>()
  let listed: readonly string[] = []
  return {
    sharedRuflo: async (tool: string, args: Record<string, unknown>): Promise<ConnectedReply> => {
      checkSharedTool(tool, args)
      const names = listed = await host.names()
      const anchor = sharedAnchor(tool)
      const pinned = bindings.get(anchor)
      const paired = names.filter(name => {
        const registration = name.split('__')[1]?.replace(/_/g, '-')
        return registration !== undefined && isSharedRegistration(registration) &&
          qualifiedToolOf(registration as SharedServer, anchor, names) !== undefined
      })
      const server = pinned ?? sharedServerOf(tool, paired) ?? (isSharedWrite(tool, args) ? null : sharedServerOf(tool, names))
      const qualified = server === null ? undefined : qualifiedToolOf(server, tool, names)
      if (server === null || qualified === undefined) {
        const registrations = names.map(name => name.split('__')[1]?.replace(/_/g, '-') ?? '')
        const connected = pinned !== undefined ? registrations.includes(pinned) : registrations.some(isSharedRegistration)
        throw new SharedError(connected ? 'unsupported' : 'disconnected', `Ruflo MCP · ${tool}${anchor !== tool ? ` (read-back: ${anchor})` : ''}`)
      }
      if (tool === 'hive-mind_broadcast' && qualifiedToolOf(server, 'hive-mind_memory', names) === undefined) {
        throw new SharedError('unsupported', 'hive-mind_memory is required to read the broadcast back')
      }
      if (qualifiedToolOf(server, anchor, names) !== undefined) bindings.set(anchor, server)
      const permission = await host.check(qualified, args)
      if (permission.decision !== 'allow') throw new SharedError('denied', `${tool} · ${plain(permission.reason ?? permission.decision, 140)}`)
      const limit = tool === 'workflow_execute' ? 600_000 : 60_000
      return new Promise((resolve, reject) => {
        const timer = host.after(limit, () => reject(new SharedError(isSharedWrite(tool, args) ? 'unknown_outcome' : 'disconnected', `${tool} timed out`)))
        void host.call(server, tool, args).then(resolve, reject).finally(() => timer.cancel())
      })
    },
    sharedToolName: (tool: string): string | undefined => {
      const server = bindings.get(sharedAnchor(tool))
      return server === undefined ? undefined : qualifiedToolOf(server, tool, listed)
    },
  }
}
