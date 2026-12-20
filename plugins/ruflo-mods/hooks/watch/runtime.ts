import { evaluate, lineFires, type Prev, type Reading } from './eval'
import { clean, createLimiter, frameWake } from './frame'
import type { Watcher } from './spec'
import { receiverArgv, receiverEnv } from './webhook'

type Level = 'info' | 'ok' | 'warn' | 'error'

/** Everything a watcher touches, handed in: the runtime holds no `$`, so a test drives it with fakes and a hand-cranked clock. */
export type Deps = {
  root: string
  now: () => number
  /** Every `ms`, until the returned function is called. */
  every: (ms: number, fn: () => void) => () => void
  run: (argv: string[], init?: { cwd?: string; timeoutMs?: number }) => Promise<{ exitCode: number; stdout: string }>
  fetch: (url: string) => Promise<{ status: number; text: string }>
  stat: (path: string) => Promise<{ size: number; mtimeMs: number } | undefined>
  /** A child for the session's life: its lines, and a way to end it. */
  spawn: (argv: string[], env?: Record<string, string>) => { lines: AsyncIterable<string>; stop: () => void }
  /** Submits a prompt as a turn of its own. */
  wake: (text: string) => Promise<void>
  say: (level: Level, text: string) => Promise<void>
  /** true: meets the criterion; false: does not; undefined: could not tell. */
  judge: (criterion: string, event: string) => Promise<boolean | undefined>
}

export type Row = { id: string; type: Watcher['type']; state: 'watching' | 'done' | 'stopped'; fired: number; woke: number; quiet: number; last?: string }

export const MAX_FAILURES = 5
export const MAX_TOASTS = 60
export const SESSION_WAKES = 30
export const MIN_WAKE_GAP_MS = 30_000

export function startWatchers(list: readonly Watcher[], d: Deps) {
  const rows = new Map<string, Row>()
  const stops: (() => void)[] = []
  const limiter = createLimiter({ minGapMs: MIN_WAKE_GAP_MS, perWatcher: id => list.find(w => w.id === id)?.maxWakes ?? 1, total: SESSION_WAKES })
  let ended = false

  const finish = (w: Watcher, state: Row['state']) => {
    const r = rows.get(w.id)
    if (r && r.state === 'watching') r.state = state
  }

  async function deliver(w: Watcher, summary: string) {
    const row = rows.get(w.id)!
    row.fired += 1
    row.last = clean(summary, 120)
    let wake = w.then === 'wake'
    if (w.judge) {
      const verdict = await d.judge(w.judge, clean(summary, 600)).catch(() => undefined)
      if (verdict === false) {
        row.quiet += 1
        return
      }
      if (verdict === undefined) wake = false
    }
    if (wake) {
      const refused = limiter.take(w.id, d.now())
      if (refused) return void (await d.say('warn', `watcher ${w.id}: wake skipped, ${refused}`))
      const framed = frameWake(w.id, summary, w.say)
      if ('held' in framed) return void (await d.say('warn', framed.held))
      row.woke += 1
      await d.wake(framed.text)
      return void (await d.say('info', `watcher ${w.id} woke the session`))
    }
    if (row.fired - row.woke > MAX_TOASTS) return
    const bad = /\b[1-9]\d* failed\b/.test(summary)
    await d.say(bad ? 'warn' : w.type === 'pr-checks' ? 'ok' : 'info', `watcher ${w.id}: ${clean(summary, 100)}`)
  }

  async function read(w: Watcher): Promise<Reading> {
    switch (w.type) {
      case 'pr-checks': {
        const r = await d.run(['gh', 'pr', 'checks', String(w.pr), '--json', 'name,bucket', ...(w.repo ? ['--repo', w.repo] : [])], { cwd: d.root, timeoutMs: 20_000 })
        return { text: r.stdout, code: r.exitCode }
      }
      case 'file': {
        const abs = w.path.startsWith('/') || /^[A-Za-z]:/.test(w.path) ? w.path : `${d.root}/${w.path}`
        const s = await d.stat(abs)
        return { text: s ? `${s.size}:${Math.trunc(s.mtimeMs)}` : 'missing' }
      }
      case 'command': {
        const r = await d.run(w.argv, { cwd: d.root, timeoutMs: 20_000 })
        return { text: r.stdout.slice(0, 4_096), code: r.exitCode }
      }
      case 'tensorust': {
        const r = await d.fetch(`https://tools.tensorust.com/watches/${w.watchId}?format=json`)
        if (r.status !== 200 || r.text.length > 2_000_000) throw new Error('public watch unavailable')
        return { text: r.text }
      }
      case 'http': {
        const r = await d.fetch(w.url)
        return { text: `${r.status} ${r.text.slice(0, 4_096)}`, code: r.status }
      }
      default:
        throw new Error('not a polled watcher')
    }
  }

  function poll(w: Watcher) {
    let prev: Prev | undefined
    let busy = false
    let failures = 0
    const tick = async () => {
      if (busy || ended || rows.get(w.id)?.state !== 'watching') return
      busy = true
      try {
        const v = evaluate(w, await read(w), prev)
        prev = v.prev
        failures = 0
        if (v.fire) {
          await deliver(w, v.summary)
          if (w.once) {
            finish(w, 'done')
            cancel()
          }
        }
      } catch {
        failures += 1
        if (failures >= MAX_FAILURES) {
          finish(w, 'stopped')
          cancel()
          await d.say('warn', `watcher ${w.id} stopped after ${MAX_FAILURES} failed checks in a row`).catch(() => undefined)
        }
      } finally {
        busy = false
      }
    }
    const cancel = d.every(w.everySec * 1_000, () => void tick())
    stops.push(cancel)
    void tick() // the first look sets the baseline (or answers a finished PR at once)
  }

  async function follow(w: Watcher) {
    let argv: string[]
    let env: Record<string, string> | undefined
    if (w.type === 'stream') argv = w.argv
    else if (w.type === 'webhook') {
      argv = receiverArgv()
      env = receiverEnv(w.port, w.path, w.secretEnv)
    } else return
    const child = d.spawn(argv, env)
    stops.push(child.stop)
    try {
      for await (const line of child.lines) {
        if (ended || rows.get(w.id)?.state !== 'watching') break
        const hit = lineFires(w, line)
        if (!hit.fire) continue
        await deliver(w, hit.summary)
        if (w.once) {
          finish(w, 'done')
          break
        }
      }
    } catch {
      /* the child ending is the normal way out */
    } finally {
      child.stop()
      if (rows.get(w.id)?.state === 'watching' && !ended) {
        finish(w, 'stopped')
        await d.say('warn', `watcher ${w.id} stopped: its ${w.type === 'webhook' ? `receiver exited (is ${w.secretEnv} set to 16 or more characters where Claude Code started, and port ${w.port} free?)` : 'command exited'}`).catch(() => undefined)
      }
    }
  }

  for (const w of list) {
    rows.set(w.id, { id: w.id, type: w.type, state: 'watching', fired: 0, woke: 0, quiet: 0 })
    if (w.type === 'stream' || w.type === 'webhook') void follow(w)
    else poll(w)
  }

  return {
    status: (): Row[] => [...rows.values()].map(r => ({ ...r })),
    stop() {
      ended = true
      for (const s of stops.splice(0)) {
        try {
          s()
        } catch {
          /* already ended */
        }
      }
      for (const r of rows.values()) if (r.state === 'watching') r.state = 'stopped'
    },
  }
}

/** One line for the status report. */
export function watchLine(rows: readonly Row[]): string {
  if (rows.length === 0) return 'none'
  const live = rows.filter(r => r.state === 'watching').length
  const woke = rows.reduce((n, r) => n + r.woke, 0)
  return `${live} of ${rows.length} watching; ${rows.reduce((n, r) => n + r.fired, 0)} events, ${woke} wakes`
}
