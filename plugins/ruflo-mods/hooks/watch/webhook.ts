/**
 * The webhook receiver (ADR-548): a small Node program the mod runs as a child for the session's life (`$.process.spawn`), so a
 * webhook reaches the session without a daemon. It is passed to `node -e` as text and configured through the environment. The mod never reads the
 * shared secret: it names the environment variable that holds it, and the receiver reads that variable itself.
 *
 * It listens on 127.0.0.1 only; exposing it (a tunnel, a reverse proxy) is the person's choice. It starts only with a secret of 16
 * characters or more, answers 404 to anything but a POST to the one path, 413 over 64 KiB, and 401 unless the request carries a valid
 * GitHub-style `X-Hub-Signature-256` (or `X-Ruflo-Signature`) HMAC-SHA256 of the body, or `Authorization: Bearer <secret>`. It remembers
 * the last 200 delivery ids so a redelivery is not announced twice. It writes ONE JSON line per accepted event, `{event, id, summary}`:
 * a short summary built from a fixed list of fields, never the raw body.
 */
export const RECEIVER_SOURCE = String.raw`
const http = require('http'), crypto = require('crypto')
const port = Number(process.env.RUFLO_WATCH_PORT), path = process.env.RUFLO_WATCH_PATH || '/hook', secret = process.env[process.env.RUFLO_WATCH_SECRET_ENV || ''] || ''
if (secret.length < 16) { console.error('ruflo watcher: the secret must be at least 16 characters'); process.exit(2) }
const seen = []
const eq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y) }
const g = (o, ...k) => k.reduce((a, x) => (a && typeof a === 'object' ? a[x] : undefined), o)
function summarise(o, raw) {
  if (!o || typeof o !== 'object') return raw.toString('utf8').replace(/\s+/g, ' ').slice(0, 300)
  const pr = g(o, 'pull_request', 'title'), run = g(o, 'workflow_run', 'name'), chk = g(o, 'check_run', 'name'), iss = g(o, 'issue', 'title')
  const parts = [g(o, 'repository', 'full_name'), g(o, 'action'),
    pr && 'PR #' + g(o, 'pull_request', 'number') + ' ' + pr,
    chk && chk + ' ' + (g(o, 'check_run', 'conclusion') || g(o, 'check_run', 'status')),
    run && run + ' ' + (g(o, 'workflow_run', 'conclusion') || g(o, 'workflow_run', 'status')),
    iss && 'issue #' + g(o, 'issue', 'number') + ' ' + iss, g(o, 'ref'), g(o, 'head_commit', 'message')]
    .filter(x => typeof x === 'string' && x).map(x => x.replace(/\s+/g, ' ').slice(0, 120))
  return parts.length ? parts.join(' | ').slice(0, 400) : 'keys: ' + Object.keys(o).slice(0, 12).join(',')
}
http.createServer((req, res) => {
  if (req.method !== 'POST' || String(req.url).split('?')[0] !== path) { res.statusCode = 404; return res.end() }
  const chunks = []; let n = 0
  req.addListener('data', c => { n += c.length; if (n > 65536) { res.statusCode = 413; res.end(); req.destroy() } else chunks.push(c) })
  req.addListener('end', () => {
    if (res.writableEnded) return
    const body = Buffer.concat(chunks)
    const sig = String(req.headers['x-hub-signature-256'] || req.headers['x-ruflo-signature'] || '')
    const want = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex')
    if (!(eq(sig, want) || eq(String(req.headers.authorization || ''), 'Bearer ' + secret))) { res.statusCode = 401; return res.end() }
    const id = String(req.headers['x-github-delivery'] || req.headers['x-ruflo-delivery'] || '').slice(0, 80)
    if (id && seen.includes(id)) { res.statusCode = 200; return res.end('duplicate') }
    if (id) { seen.push(id); if (seen.length > 200) seen.shift() }
    const event = String(req.headers['x-github-event'] || req.headers['x-ruflo-event'] || 'webhook').slice(0, 64)
    let obj; try { obj = JSON.parse(body.toString('utf8')) } catch { obj = undefined }
    process.stdout.write(JSON.stringify({ event, id, summary: summarise(obj, body) }) + '\n')
    res.statusCode = 202; res.end('accepted')
  })
}).listen(port, '127.0.0.1', () => process.stdout.write(JSON.stringify({ event: 'ready', port }) + '\n'))
`

export const receiverArgv = (): string[] => ['node', '-e', RECEIVER_SOURCE]
export const receiverEnv = (port: number, path: string, secretEnv: string): Record<string, string> => ({
  RUFLO_WATCH_PORT: String(port),
  RUFLO_WATCH_PATH: path,
  RUFLO_WATCH_SECRET_ENV: secretEnv,
})
