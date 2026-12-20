/**
 * Watcher specs (ADR-548): the shape of `watchers.json`, validated. Pure: no `$`, no I/O.
 *
 * Two files are read, and what each may ask for differs. The PROJECT file (`<root>/.claude-flow/watchers.json`) arrives with a clone, so
 * it may only name the two built-ins that run a fixed, argument-checked command or a stat (`pr-checks`, `file`). The USER file
 * (`~/.claude-flow/watchers.json`) is the person's own and may also run commands, fetch URLs, follow a stream and open a webhook
 * receiver. A watcher that is not allowed from its file is dropped with a problem line, never run.
 */

export type Scope = 'project' | 'user'
export type Then = 'toast' | 'wake'

type Base = {
  id: string
  everySec: number
  then: Then
  once: boolean
  maxWakes: number
  /** A plain-language criterion: one haiku call decides whether an event meets it. A failed call downgrades the wake to a toast. */
  judge?: string
  /** A note for the model, shown beside the event as the watcher owner's words, screened like the event. */
  say?: string
}

export type Watcher =
  | (Base & { type: 'pr-checks'; pr: number; repo?: string })
  | (Base & { type: 'file'; path: string })
  | (Base & { type: 'command'; argv: string[]; on: 'change' | 'match' | 'exit0'; match?: string })
  | (Base & { type: 'http'; url: string; on: 'change' | 'match'; match?: string })
  | (Base & { type: 'tensorust'; watchId: string })
  | (Base & { type: 'stream'; argv: string[]; match?: string })
  | (Base & { type: 'webhook'; port: number; path: string; secretEnv: string; events?: string[] })

export type Parsed = { watchers: Watcher[]; problems: string[] }

export const MAX_WATCHERS = 16
export const MIN_EVERY_SEC = 15
export const MAX_EVERY_SEC = 86_400
export const MAX_WAKES_CAP = 20
const ID = /^[A-Za-z0-9._-]{1,48}$/
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
const SECRET_ENV = /^[A-Z][A-Z0-9_]{2,63}$/
const PATHNAME = /^\/[A-Za-z0-9._/-]{0,63}$/

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0') ? v : undefined)
const int = (v: unknown, lo: number, hi: number, fallback: number) => (typeof v === 'number' && Number.isInteger(v) ? Math.min(hi, Math.max(lo, v)) : fallback)

function argv(v: unknown): string[] | undefined {
  if (!Array.isArray(v) || v.length < 1 || v.length > 16) return undefined
  const out = v.map(x => str(x, 512))
  return out.every((x): x is string => x !== undefined) ? out : undefined
}

/** A pattern the person wrote for a stream or command: bounded, and it must compile. */
function pattern(v: unknown): string | undefined | null {
  if (v === undefined) return undefined
  const s = str(v, 200)
  if (!s) return null
  try {
    new RegExp(s)
    return s
  } catch {
    return null
  }
}

/** A file path a project watcher may stat: relative, no `..`, no drive or NUL. */
export const isProjectPath = (p: string) => !p.startsWith('/') && !p.startsWith('\\') && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes('..')

const ALLOWED: Record<Scope, ReadonlySet<string>> = {
  project: new Set(['pr-checks', 'file']),
  user: new Set(['pr-checks', 'file', 'command', 'http', 'tensorust', 'stream', 'webhook']),
}

export function parseWatchers(text: string | undefined, scope: Scope): Parsed {
  const problems: string[] = []
  if (text === undefined) return { watchers: [], problems }
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return { watchers: [], problems: ['watchers.json is not valid JSON'] }
  }
  const list = isObj(doc) && Array.isArray(doc.watchers) ? doc.watchers : undefined
  if (!list) return { watchers: [], problems: ['watchers.json needs a "watchers" array'] }

  const watchers: Watcher[] = []
  const seen = new Set<string>()
  for (const raw of list.slice(0, MAX_WATCHERS * 2)) {
    if (watchers.length >= MAX_WATCHERS) {
      problems.push(`more than ${MAX_WATCHERS} watchers; the rest are ignored`)
      break
    }
    if (!isObj(raw)) {
      problems.push('a watcher entry is not an object')
      continue
    }
    const id = typeof raw.id === 'string' && ID.test(raw.id) ? raw.id : undefined
    if (!id) {
      problems.push('a watcher needs an id of 1-48 letters, digits, . _ -')
      continue
    }
    if (seen.has(id)) {
      problems.push(`${id}: duplicate id`)
      continue
    }
    const type = typeof raw.type === 'string' ? raw.type : ''
    if (!ALLOWED.user.has(type)) {
      problems.push(`${id}: unknown type`)
      continue
    }
    if (!ALLOWED[scope].has(type)) {
      problems.push(`${id}: type "${type}" is only honoured from ~/.claude-flow/watchers.json, not from a project file`)
      continue
    }
    const base: Base = {
      id,
      everySec: int(raw.everySec, type === 'pr-checks' ? 30 : MIN_EVERY_SEC, MAX_EVERY_SEC, 60),
      then: raw.then === 'wake' ? 'wake' : 'toast',
      once: typeof raw.once === 'boolean' ? raw.once : type === 'pr-checks',
      maxWakes: int(raw.maxWakes, 1, MAX_WAKES_CAP, 3),
      judge: str(raw.judge, 200),
      say: str(raw.say, 200),
    }
    const w = build(type, raw, base, scope)
    if (typeof w === 'string') {
      problems.push(`${id}: ${w}`)
      continue
    }
    seen.add(id)
    watchers.push(w)
  }
  return { watchers, problems }
}

function build(type: string, raw: Record<string, unknown>, base: Base, scope: Scope): Watcher | string {
  const match = pattern(raw.match)
  if (match === null) return 'match is not a valid pattern of 200 characters or fewer'
  switch (type) {
    case 'pr-checks': {
      const pr = typeof raw.pr === 'number' && Number.isInteger(raw.pr) && raw.pr > 0 && raw.pr < 10_000_000 ? raw.pr : undefined
      if (!pr) return 'pr must be a pull request number'
      if (raw.repo !== undefined && !(typeof raw.repo === 'string' && REPO.test(raw.repo))) return 'repo must look like owner/name'
      return { ...base, type, pr, repo: raw.repo as string | undefined }
    }
    case 'file': {
      const path = str(raw.path, 400)
      if (!path) return 'path is required'
      if (scope === 'project' && !isProjectPath(path)) return 'a project file may only watch a path inside the project'
      return { ...base, type, path }
    }
    case 'command': {
      const a = argv(raw.argv)
      if (!a) return 'argv must be 1-16 strings'
      const on = raw.on === 'match' || raw.on === 'exit0' ? raw.on : 'change'
      if (on === 'match' && !match) return 'on "match" needs a match pattern'
      return { ...base, type, argv: a, on, match }
    }
    case 'tensorust': {
      const watchId = str(raw.watchId, 34)
      if (!watchId || !/^(?:us-software-jobs|nasa-posts|w-[a-f0-9]{32})$/.test(watchId)) return 'a public Tensorust watchId is required'
      return { ...base, type, watchId, everySec: int(raw.everySec, 900, MAX_EVERY_SEC, 3_600) }
    }
    case 'http': {
      const url = str(raw.url, 1_000)
      if (!url || !/^https?:\/\//i.test(url)) return 'url must be http or https'
      const on = raw.on === 'match' ? 'match' : 'change'
      if (on === 'match' && !match) return 'on "match" needs a match pattern'
      return { ...base, type, url, on, match }
    }
    case 'stream': {
      const a = argv(raw.argv)
      return a ? { ...base, type, argv: a, match } : 'argv must be 1-16 strings'
    }
    case 'webhook': {
      const port = int(raw.port, 1_024, 65_535, 8_787)
      const path = typeof raw.path === 'string' && PATHNAME.test(raw.path) ? raw.path : '/hook'
      const secretEnv = typeof raw.secretEnv === 'string' && SECRET_ENV.test(raw.secretEnv) ? raw.secretEnv : undefined
      if (!secretEnv) return 'secretEnv must name an environment variable (CAPITALS, digits, _) that holds the shared secret'
      const events = Array.isArray(raw.events) ? raw.events.map(e => str(e, 64)).filter((e): e is string => !!e).slice(0, 16) : undefined
      return { ...base, type, port, path, secretEnv, events: events?.length ? events : undefined }
    }
    default:
      return 'unknown type'
  }
}
