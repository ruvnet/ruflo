import fs from 'node:fs'
import { runCodexHook, hookFailure } from '../../../scripts/lib/codex-mod-runtime.mjs'
import { newStats, STATUS_PATH, statusText, type Stats } from './status'
import { answer } from './command'
import { verdict } from './guard'
import { importPath, importVerdict, isImport, IMPORT_MAX_BYTES } from './import'
import { WRITERS } from './tools'

/** What the native adapter runs: the guard only. Recall needs the Claude mod's MCP access, so it stays off here. */
const MODE = { recall: false, recallLimit: 3, recallDeadlineMs: 800, guard: true, source: 'none' } as const

/** The Claude guard's `memory_import` layer, read synchronously: best effort, so any path, stat or read problem lets the import through. */
function importRefusal(tool: string, input: unknown): string | undefined {
  if (!isImport(tool)) return undefined
  const file = importPath(input, process.cwd(), process.env.HOME)
  if (file === undefined) return undefined
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > IMPORT_MAX_BYTES) return undefined
    return importVerdict(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

runCodexHook<Stats>({ name: 'ruflo-agentdb', writers: [...WRITERS], newStats, statusPath: STATUS_PATH,
  verdict: (tool, input) => verdict(tool, input) ?? importRefusal(tool, input),
  answer: (args: string, deps: { stats: Stats }) => answer(args, { opts: MODE, stats: { ...newStats(), ...deps.stats }, read: async () => undefined, nowMs: async () => Date.now() }),
  statusText: (stats, now) => statusText(stats, MODE, now),
  count: (stats, tool, input, reason) => { if (reason !== undefined) stats.blocked++ },
}).catch(() => hookFailure('ruflo-agentdb'))
