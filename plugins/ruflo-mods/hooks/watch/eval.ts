import type { Watcher } from './spec'

/** What one look at the world returned: text to compare, and an exit code where there is one. */
export type Reading = { text: string; code?: number }
/** What the last look left behind, to tell a change from a state that simply persists. */
export type Prev = { sig: string; matched: boolean }
export type Verdict = { fire: boolean; summary: string; prev: Prev }

type Check = { name: string; bucket: string }

/** `gh pr checks --json name,bucket` output, or undefined when it is not that. */
export function readChecks(text: string): Check[] | undefined {
  try {
    const v: unknown = JSON.parse(text)
    if (!Array.isArray(v)) return undefined
    return v.flatMap(c => {
      const o = c as { name?: unknown; bucket?: unknown }
      return typeof o?.name === 'string' && typeof o.bucket === 'string' ? [{ name: o.name, bucket: o.bucket }] : []
    })
  } catch {
    return undefined
  }
}

export function summariseChecks(pr: number, checks: Check[]) {
  const count = (b: string) => checks.filter(c => c.bucket === b).length
  const fail = checks.filter(c => c.bucket === 'fail' || c.bucket === 'cancel')
  const pending = count('pending')
  const line = `PR #${pr} checks: ${count('pass')} passed, ${fail.length} failed, ${pending} pending, ${count('skipping')} skipped`
  const names = fail.slice(0, 5).map(c => c.name).join(', ')
  return { terminal: checks.length > 0 && pending === 0, sig: `${count('pass')}/${fail.length}/${pending}/${count('skipping')}`, summary: names ? `${line}. Failed: ${names}` : line }
}

const clip = (s: string, n = 400) => (s.length > n ? `${s.slice(0, n)}…` : s)
const matches = (re: string | undefined, text: string) => {
  if (!re) return false
  try {
    return new RegExp(re).test(text.slice(0, 4_096))
  } catch {
    return false
  }
}

/**
 * Whether this look is worth telling anyone about. A fire is an EDGE: the first look only sets the baseline (a state that already
 * holds is not news), except for `pr-checks`, where "already finished" is exactly the answer being waited for.
 */
export function evaluate(w: Watcher, r: Reading, prev: Prev | undefined): Verdict {
  switch (w.type) {
    case 'pr-checks': {
      const checks = readChecks(r.text)
      if (!checks) return { fire: false, summary: `PR #${w.pr}: gh did not return a check list`, prev: prev ?? { sig: '', matched: false } }
      const s = summariseChecks(w.pr, checks)
      const fire = s.terminal && (!prev || !prev.matched || prev.sig !== s.sig)
      return { fire, summary: s.summary, prev: { sig: s.sig, matched: s.terminal } }
    }
    case 'file': {
      const sig = r.text
      return { fire: !!prev && prev.sig !== sig, summary: `${w.path} ${sig === 'missing' ? 'is gone' : 'changed'} (${sig})`, prev: { sig, matched: false } }
    }
    case 'tensorust': {
      // The body changes on every sample. Only the sequence number advances
      // on a new event. A recreated watch has its own baseline and cursor.
      const data = JSON.parse(r.text) as { id?: unknown; product?: unknown; started_at?: unknown; cursor?: unknown }
      const cursor = data?.cursor
      if (data?.id !== w.watchId || (data.product !== 'linkedin-jobs' && data.product !== 'instagram-posts') ||
        typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0 ||
        typeof data.started_at !== 'string' || !Number.isFinite(Date.parse(data.started_at))) {
        throw new Error('invalid public watch')
      }
      const start = Date.parse(data.started_at)
      const [priorStart, priorCursor] = prev?.sig.split('/').map(Number) ?? []
      // Out-of-order reads must not rewind the baseline and replay a notification.
      if (prev && priorStart !== undefined && priorCursor !== undefined &&
        (start < priorStart || (start === priorStart && cursor <= priorCursor))) return { fire: false, summary: '', prev }
      const delta = priorStart === start && priorCursor !== undefined ? cursor - priorCursor : 0
      const source = data.product === 'linkedin-jobs' ? 'LinkedIn jobs' : 'Instagram posts'
      const summary = `${source}: ${delta} new watch event${delta === 1 ? '' : 's'}`
      return { fire: delta > 0, summary, prev: { sig: `${start}/${cursor}`, matched: false } }
    }
    case 'command':
    case 'http': {
      const on = w.on
      const sig = `${r.code ?? ''}:${hash(r.text)}`
      const matched = on === 'exit0' ? r.code === 0 : on === 'match' ? matches(w.type === 'command' || w.type === 'http' ? w.match : undefined, r.text) : false
      const fire = on === 'change' ? !!prev && prev.sig !== sig : matched && !prev?.matched
      const what = w.type === 'command' ? w.argv[0] : new URL(w.url).host
      return { fire, summary: clip(`${what}: ${on === 'change' ? 'output changed' : on === 'exit0' ? 'exited 0' : 'matched'}. ${r.text.trim()}`), prev: { sig, matched } }
    }
    default:
      return { fire: false, summary: '', prev: prev ?? { sig: '', matched: false } }
  }
}

/** A short stable fingerprint (FNV-1a, 32 bit): equality only, never a security boundary. */
export function hash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

/** One line from a stream or the webhook receiver: does it count? `events` filters a webhook by event name. */
export function lineFires(w: Watcher, line: string): { fire: boolean; summary: string } {
  if (w.type === 'stream') return { fire: !w.match || matches(w.match, line), summary: clip(line) }
  if (w.type === 'webhook') {
    try {
      const o = JSON.parse(line) as { event?: unknown; summary?: unknown }
      const event = typeof o.event === 'string' ? o.event : 'webhook'
      if (event === 'ready') return { fire: false, summary: '' }
      if (w.events && !w.events.includes(event)) return { fire: false, summary: '' }
      return { fire: true, summary: clip(`${event}: ${typeof o.summary === 'string' ? o.summary : ''}`) }
    } catch {
      return { fire: false, summary: '' }
    }
  }
  return { fire: false, summary: '' }
}
