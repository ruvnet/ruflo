/** The connected transport uses Claude Code's session, not another credential, CLI or state directory. */
export type ConnectedReply = Readonly<{
  structuredContent?: unknown
  content?: readonly { type: string; text?: string }[]
  isError?: boolean
}>

export type Invocation = Readonly<{ tool: string; args: Record<string, unknown> }>
export type ConnectedCall = (tool: string, args: Record<string, unknown>) => Promise<ConnectedReply>
export type ConnectedRun = { exitCode: number; stdout: string; stderr: string }

/** These are the existing shared Ruflo server registrations, not similarly named plugin tools. */
const SHARED_SERVERS = ['ruflo', 'ruflo-memory', 'ruflo-ops', 'ruflo-automation', 'ruflo-lab'] as const
export type SharedServer = typeof SHARED_SERVERS[number]

/** Engine tool names may sanitize hyphens; the MCP call still uses the original server and tool names. */
export function qualifiedToolOf(server: SharedServer, tool: string, names: readonly string[]): string | undefined {
  for (const prefix of [server, server.replace(/-/g, '_')]) {
    for (const spelling of [tool, tool.replace(/-/g, '_')]) {
      const qualified = `mcp__${prefix}__${spelling}`
      if (names.includes(qualified)) return qualified
    }
  }
  return undefined
}

export const isSharedRegistration = (name: string): boolean => /^(?:ruflo|ruflo[-_](?:memory|ops|automation|lab))$/.test(name)

export function sharedServerOf(tool: string, names: readonly string[]): SharedServer | null {
  if (qualifiedToolOf('ruflo', tool, names) !== undefined) return 'ruflo'
  const matches = SHARED_SERVERS.filter(server => qualifiedToolOf(server, tool, names) !== undefined)
  return matches.length === 1 ? matches[0] ?? null : null
}

const objectOf = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

const collectionOf = (value: unknown): unknown[] | Record<string, unknown> | null =>
  Array.isArray(value) ? value : objectOf(value)

/** Recognize the console's exact argv form. Never evaluate a shell string or infer a server from argv. */
export function mcpExecOf(cli: readonly string[], argv: readonly string[]): Invocation | null {
  if (!cli.every((arg, index) => argv[index] === arg)) return null
  const [group, command, toolFlag, tool, paramsFlag, json, ...extra] = argv.slice(cli.length)
  if (group !== 'mcp' || command !== 'exec' || toolFlag !== '-t' || typeof tool !== 'string' || !/^[a-z][a-z0-9_-]{0,127}$/.test(tool) || extra.length > 0) return null
  if (paramsFlag === undefined) return { tool, args: {} }
  if (paramsFlag !== '-p' || typeof json !== 'string') return null
  try {
    const args = objectOf(JSON.parse(json))
    return args === null ? null : { tool, args }
  } catch {
    return null
  }
}

/** Never infer JSON from log prefixes, user text, images, or ambiguous answers. */
export function connectedResult(reply: ConnectedReply): unknown[] | Record<string, unknown> | null {
  if (reply.isError) return null
  const structured = collectionOf(reply.structuredContent)
  if (structured !== null) return structured
  const first = reply.content?.[0]
  if (reply.content?.length !== 1 || first?.type !== 'text' || typeof first.text !== 'string') return null
  try {
    return collectionOf(JSON.parse(first.text))
  } catch {
    return null
  }
}

const failed = (stderr: string): ConnectedRun => ({ exitCode: 1, stdout: '', stderr })

/** Adapt just the result, not the parameters, to the existing CLI result consumers. No local fallback. */
export async function connectedRun(call: ConnectedCall, { tool, args }: Invocation): Promise<ConnectedRun> {
  try {
    const reply = await call(tool, args)
    if (reply.isError) return failed('Connected Ruflo MCP refused the tool call')
    const result = connectedResult(reply)
    if (result === null) return failed('Connected Ruflo MCP returned no JSON result')
    return { exitCode: 0, stdout: `Result:\n${JSON.stringify(result)}\n`, stderr: '' }
  } catch {
    return failed('Connected Ruflo MCP is unavailable; no local fallback')
  }
}
