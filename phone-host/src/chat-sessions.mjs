// The agent sessions this host started, and where their transcripts are. The chat view only ever
// reads a transcript through this registry: a phone names (agent, session id), never a path, and
// the file must resolve (after symlinks) inside the agent's own transcript root — Claude Code's
// `projects` dir, Codex's `sessions` dir. Layouts follow Orca's session-file resolver
// (src/main/native-chat/session-file-resolver.ts, session-file-id-layouts.ts,
// ai-vault/session-scanner-roots.ts; MIT, see NOTICE).
import { randomUUID } from 'node:crypto';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';

export const CHAT_AGENTS = new Set(['claude', 'codex']);
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;
const CODEX_ROLLOUT = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([A-Za-z0-9-]{8,128})\.jsonl$/;
const MAX_SESSIONS = 256;
const LAUNCH_SKEW_MS = 5_000;
const MAX_META_LINE_BYTES = 4 * 1024 * 1024;

const absOr = (v, fallback) => (typeof v === 'string' && isAbsolute(v.trim()) ? v.trim() : fallback);

/** Claude's `projects` and Codex's `sessions` roots for this user (CLAUDE_CONFIG_DIR / CODEX_HOME honoured). */
export function defaultChatRoots(env = process.env) {
  const claudeHome = join(homedir(), '.claude');
  const claude = [join(absOr(env.CLAUDE_CONFIG_DIR, claudeHome), 'projects'), join(claudeHome, 'projects')];
  return {
    claude: [...new Set(claude)],
    codex: [join(absOr(env.CODEX_HOME, join(homedir(), '.codex')), 'sessions')],
  };
}

const MAX_CLAUDE_CONFIG_BYTES = 32 * 1024 * 1024;

/**
 * Whether Claude Code already trusts this exact folder (`projects[cwd].hasTrustDialogAccepted` in
 * its `.claude.json`), so it will not stop at its first-run trust prompt. Anything unreadable, and
 * a trust only a parent folder holds, counts as not trusted: the cost is that the phone shows the
 * terminal a little longer, never that the prompt is hidden behind the chat view.
 */
export async function claudeFolderTrusted(cwd, env = process.env) {
  const files = [...new Set([join(absOr(env.CLAUDE_CONFIG_DIR, homedir()), '.claude.json'), join(homedir(), '.claude.json')])];
  let real;
  try { real = await realpath(cwd); } catch { real = cwd; }
  for (const file of files) {
    try {
      if ((await stat(file)).size > MAX_CLAUDE_CONFIG_BYTES) continue;
      const fh = await open(file, 'r');
      let text;
      try { text = await fh.readFile('utf8'); } finally { await fh.close(); }
      const projects = JSON.parse(text)?.projects;
      if (projects && typeof projects === 'object' && [cwd, real].some((p) => Object.hasOwn(projects, p) && projects[p]?.hasTrustDialogAccepted === true)) return true;
    } catch { /* missing or unreadable: not trusted */ }
  }
  return false;
}

/** Claude Code's project directory name for a cwd (every non-alphanumeric becomes '-'). */
export const claudeProjectSlug = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, '-');

export const isSessionId = (v) => typeof v === 'string' && SESSION_ID.test(v);

/** `file` after symlinks, if it is a regular file strictly inside one of `roots`; else null. */
export async function confinedFile(file, roots) {
  let real;
  try { real = await realpath(file); if (!(await stat(real)).isFile()) return null; } catch { return null; }
  for (const root of roots) {
    let r;
    try { r = await realpath(root); } catch { continue; }
    if (real.startsWith(r + sep)) return real;
  }
  return null;
}

async function listDir(dir) {
  try { return await readdir(dir, { withFileTypes: true }); } catch { return []; }
}

/** First line of a file (bounded), parsed as JSON, or null. Codex's session_meta line is tens of KB. */
async function readFirstJsonLine(file) {
  let fh;
  try {
    fh = await open(file, 'r');
    const chunks = []; let total = 0;
    for (;;) {
      const buf = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (bytesRead === 0) return null;
      const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
      chunks.push(buf.subarray(0, nl === -1 ? bytesRead : nl));
      total += bytesRead;
      if (nl !== -1) break;
      if (total > MAX_META_LINE_BYTES) return null;
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { return null; } finally { await fh?.close(); }
}

const pad = (n) => String(n).padStart(2, '0');
/** `YYYY/MM/DD` day directories (local and UTC) from `since` through now. */
function codexDayDirs(since, now) {
  const out = new Set();
  for (let t = since - 86_400_000; t <= now + 86_400_000; t += 3_600_000) {
    const d = new Date(t);
    out.add(join(String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
    out.add(join(String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())));
  }
  return [...out];
}

/**
 * @param {{ roots?: { claude: string[], codex: string[] }, pollMs?: number, maxPollMs?: number }} [o]
 */
export function createChatSessions({ roots = defaultChatRoots(), pollMs = 1_000, maxPollMs = 5_000 } = {}) {
  /** `${agent}:${sessionId}` -> session */
  const sessions = new Map();
  const remember = (s) => {
    sessions.set(`${s.agent}:${s.sessionId}`, s);
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  };
  const claimedCodex = () => new Set([...sessions.values()].filter((s) => s.agent === 'codex').map((s) => s.sessionId));

  /** A new Claude session id, and the path Claude will write its transcript to. */
  function startClaude({ cwd }) {
    const sessionId = randomUUID();
    const s = { agent: 'claude', sessionId, cwd, transcriptPath: join(roots.claude[0], claudeProjectSlug(cwd), `${sessionId}.jsonl`) };
    remember(s);
    return s;
  }

  async function findCodexRollout(cwd, launchedAt) {
    let realCwd;
    try { realCwd = await realpath(cwd); } catch { realCwd = cwd; }
    const claimed = claimedCodex();
    let best = null;
    for (const root of roots.codex) {
      for (const day of codexDayDirs(launchedAt, Date.now())) {
        const dir = join(root, day);
        for (const ent of await listDir(dir)) {
          const id = ent.isFile() ? CODEX_ROLLOUT.exec(ent.name)?.[1] : null;
          if (!id || claimed.has(id)) continue;
          const file = join(dir, ent.name);
          try { if ((await stat(file)).mtimeMs < launchedAt - LAUNCH_SKEW_MS) continue; } catch { continue; }
          const meta = await readFirstJsonLine(file);
          const p = meta?.type === 'session_meta' ? meta.payload : null;
          if (!p || (p.id !== id && p.session_id !== id) || typeof p.cwd !== 'string') continue;
          const started = Date.parse(p.timestamp);
          if (!Number.isFinite(started) || started < launchedAt - LAUNCH_SKEW_MS) continue;
          let metaCwd;
          try { metaCwd = await realpath(p.cwd); } catch { metaCwd = p.cwd; }
          if (metaCwd !== realCwd) continue;
          if (!best || started < best.started) best = { id, file, started };
        }
      }
    }
    return best;
  }

  /**
   * Codex names its session itself and writes the rollout file lazily (at the first prompt), so
   * the host watches for the earliest unclaimed rollout that started after the launch, in this
   * workspace. `alive()` false stops the search (the tab closed).
   */
  function watchCodex({ cwd, launchedAt = Date.now(), alive, onFound }) {
    let delay = pollMs; let timer = null; let stopped = false;
    const tick = async () => {
      timer = null;
      if (stopped || !alive()) return;
      const hit = await findCodexRollout(cwd, launchedAt).catch(() => null);
      if (stopped || !alive()) return;
      if (hit && !claimedCodex().has(hit.id)) {
        const s = { agent: 'codex', sessionId: hit.id, cwd, transcriptPath: hit.file };
        remember(s);
        onFound(s);
        return;
      }
      delay = Math.min(delay * 1.5, maxPollMs);
      timer = setTimeout(tick, delay); timer.unref?.();
    };
    timer = setTimeout(tick, 0); timer.unref?.();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }

  /** The registered session for exactly (agent, sessionId), or null. */
  function find(agent, sessionId) {
    if (!CHAT_AGENTS.has(agent) || !isSessionId(sessionId)) return null;
    return sessions.get(`${agent}:${sessionId}`) ?? null;
  }

  /** The session's transcript file, confined to the agent's root, or null while it does not exist. */
  async function resolveFile(s) {
    const rootsFor = roots[s.agent];
    if (s.agent === 'codex') {
      return basename(s.transcriptPath).endsWith(`-${s.sessionId}.jsonl`) ? confinedFile(s.transcriptPath, rootsFor) : null;
    }
    const name = `${s.sessionId}.jsonl`;
    const direct = await confinedFile(s.transcriptPath, rootsFor);
    if (direct && basename(direct) === name) return direct;
    // Claude shortens and hashes very long project names: look one level down for the id.
    for (const root of rootsFor) {
      for (const ent of await listDir(root)) {
        if (!ent.isDirectory()) continue;
        const hit = await confinedFile(join(root, ent.name, name), rootsFor);
        if (hit && basename(hit) === name) return hit;
      }
    }
    return null;
  }

  return { startClaude, watchCodex, find, resolveFile, roots };
}
