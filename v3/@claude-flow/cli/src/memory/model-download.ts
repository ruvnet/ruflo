/**
 * Resumable model-file download (#5348).
 *
 * transformers.js downloads model weights itself, in one request, with no
 * resume. A dropped connection on a 470 MB `onnx/model.onnx` throws away
 * everything fetched so far, the memory layer falls back to hash (mock)
 * vectors, and the next attempt starts again from byte zero.
 *
 * This module fetches the weights file into transformers.js's own file-cache
 * layout (`<cacheDir>/<modelId>/<file>`, the key both @huggingface/transformers
 * and @xenova/transformers use for the `main` revision) before the pipeline
 * is created, so the library finds it cached:
 *
 *  - bytes go to `<file>.partial`; a later attempt resumes with an HTTP Range
 *    request when the server answers 206, and restarts cleanly on 200;
 *  - the expected size and sha256 come from the Hub's `X-Linked-Size` /
 *    `X-Linked-ETag` headers when present (else Content-Length), and are
 *    checked before the partial file is renamed into place;
 *  - an exclusive lock stops two processes (CLI, MCP server, hooks) from
 *    appending to the same partial file.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RemoteFileInfo {
  status: number;
  size?: number;
  sha256?: string;
}

export interface DownloadOptions {
  fetchImpl?: FetchLike;
  /** Attempts after the first one. */
  retries?: number;
  /** Abort a request that delivers no bytes for this long. */
  idleTimeoutMs?: number;
  /** Base backoff between attempts (doubles each time, capped at 30 s). */
  backoffMs?: number;
  /** A lock older than this (no progress touch) is treated as abandoned. */
  staleLockMs?: number;
  onProgress?: (p: { bytes: number; total?: number }) => void;
}

export interface DownloadResult {
  path: string;
  bytes: number;
  resumedFrom: number;
  sha256Verified: boolean;
}

export class ModelDownloadError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'busy' | 'integrity' | 'network' | 'http',
    readonly partialPath?: string,
  ) {
    super(message);
    this.name = 'ModelDownloadError';
  }
}

const SHA256_RE = /^[0-9a-f]{64}$/;

function parseIntHeader(res: Response, name: string): number | undefined {
  const v = res.headers.get(name);
  if (!v) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function parseSha256(res: Response): string | undefined {
  const raw = res.headers.get('x-linked-etag') ?? res.headers.get('etag');
  if (!raw) return undefined;
  const v = raw.replace(/^W\//, '').replace(/"/g, '').trim().toLowerCase();
  return SHA256_RE.test(v) ? v : undefined;
}

/**
 * HEAD the file without following the redirect first: the Hub's 302 carries
 * `X-Linked-Size` and `X-Linked-ETag` (the LFS sha256), which the CDN
 * response it points at does not.
 */
export async function probeRemoteFile(url: string, fetchImpl: FetchLike = fetch): Promise<RemoteFileInfo> {
  const headers = { 'Accept-Encoding': 'identity' };
  const first = await fetchImpl(url, { method: 'HEAD', redirect: 'manual', headers });
  const linkedSize = parseIntHeader(first, 'x-linked-size');
  const sha256 = parseSha256(first);
  if (first.status >= 300 && first.status < 400) {
    if (linkedSize !== undefined) return { status: 200, size: linkedSize, sha256 };
    const followed = await fetchImpl(url, { method: 'HEAD', redirect: 'follow', headers });
    return { status: followed.status, size: parseIntHeader(followed, 'content-length'), sha256: sha256 ?? parseSha256(followed) };
  }
  return { status: first.status, size: linkedSize ?? parseIntHeader(first, 'content-length'), sha256 };
}

function fileSize(p: string): number {
  try { return fs.statSync(p).size; } catch { return 0; }
}

/** A lock written on this host by a process that no longer exists (e.g. SIGKILLed mid-download). */
function lockOwnerIsDead(lockPath: string): boolean {
  try {
    const [pidStr, host] = fs.readFileSync(lockPath, 'utf8').trim().split(/\s+/);
    const pid = Number(pidStr);
    if (host !== os.hostname() || !Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
  } catch {
    return false;
  }
}

function acquireLock(lockPath: string, staleMs: number): () => void {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid} ${os.hostname()} ${new Date().toISOString()}\n`);
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(lockPath); } catch { /* already gone */ } };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let age = 0;
      try { age = Date.now() - fs.statSync(lockPath).mtimeMs; } catch { continue; }
      if (age < staleMs && !lockOwnerIsDead(lockPath)) break;
      try { fs.unlinkSync(lockPath); } catch { /* raced with another cleaner */ }
    }
  }
  throw new ModelDownloadError(`another process is downloading this file (lock ${lockPath})`, 'busy');
}

async function sha256File(p: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(p)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stream one response body into the partial file. Returns bytes written. */
async function writeBody(
  res: Response,
  partial: string,
  append: boolean,
  idleTimeoutMs: number,
  controller: AbortController,
  onChunk: (n: number) => void,
): Promise<void> {
  if (!res.body) throw new Error('response has no body');
  const fh = await fs.promises.open(partial, append ? 'a' : 'w');
  let timer = setTimeout(() => controller.abort(), idleTimeoutMs);
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), idleTimeoutMs);
      await fh.write(chunk);
      onChunk(chunk.byteLength);
    }
  } finally {
    clearTimeout(timer);
    await fh.close();
  }
}

/**
 * Download `url` to `dest`, resuming from `dest.partial` when possible.
 * Throws ModelDownloadError; the partial file is kept on network failure so
 * the next call resumes, and deleted on an integrity failure.
 */
export async function downloadFileResumable(url: string, dest: string, opts: DownloadOptions = {}): Promise<DownloadResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const retries = opts.retries ?? 5;
  const idleTimeoutMs = opts.idleTimeoutMs ?? 60_000;
  const backoffMs = opts.backoffMs ?? 1_000;
  const partial = `${dest}.partial`;
  const metaPath = `${partial}.json`;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const release = acquireLock(`${dest}.lock`, opts.staleLockMs ?? 10 * 60_000);
  try {
    const info = await probeRemoteFile(url, fetchImpl);
    if (info.status === 404) throw new ModelDownloadError(`${url} not found (404)`, 'not-found');
    if (info.status >= 400) throw new ModelDownloadError(`${url} answered HTTP ${info.status}`, 'http');

    // A partial file from a different remote version cannot be resumed.
    try {
      const prev = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as RemoteFileInfo;
      if (prev.size !== info.size || prev.sha256 !== info.sha256) fs.rmSync(partial, { force: true });
    } catch { if (!fs.existsSync(metaPath)) fs.rmSync(partial, { force: true }); }
    fs.writeFileSync(metaPath, JSON.stringify({ size: info.size, sha256: info.sha256 }));

    const resumedFrom = fileSize(partial);
    let lastError: unknown;
    let lastTouch = 0;
    // Only attempts that added no bytes count against `retries`: a large file
    // over a link that drops every few minutes still finishes, while a dead
    // link gives up after `retries + 1` fruitless tries.
    let failures = 0;
    let attempts = 0;
    while (failures <= retries) {
      attempts++;
      let offset = fileSize(partial);
      if (info.size !== undefined && offset > info.size) { fs.rmSync(partial, { force: true }); offset = 0; }
      if (info.size !== undefined && offset === info.size) { lastError = undefined; break; }
      const controller = new AbortController();
      const headers: Record<string, string> = { 'Accept-Encoding': 'identity' };
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      try {
        const res = await fetchImpl(url, { headers, signal: controller.signal, redirect: 'follow' });
        let append = false;
        if (res.status === 206) {
          const start = Number(/bytes (\d+)-/.exec(res.headers.get('content-range') ?? '')?.[1]);
          if (start !== offset) { await res.body?.cancel(); fs.rmSync(partial, { force: true }); throw new Error('server resumed at the wrong offset'); }
          append = true;
        } else if (res.status === 416) {
          await res.body?.cancel();
          fs.rmSync(partial, { force: true });
          throw new Error('server rejected the resume range');
        } else if (res.status === 404) {
          throw new ModelDownloadError(`${url} not found (404)`, 'not-found');
        } else if (res.status !== 200) {
          await res.body?.cancel();
          throw new Error(`HTTP ${res.status}`);
        }
        let bytes = append ? offset : 0;
        await writeBody(res, partial, append, idleTimeoutMs, controller, (n) => {
          bytes += n;
          opts.onProgress?.({ bytes, total: info.size });
          if (Date.now() - lastTouch > 5_000) {
            lastTouch = Date.now();
            try { const t = new Date(); fs.utimesSync(`${dest}.lock`, t, t); } catch { /* lock touch is best effort */ }
          }
        });
        if (info.size === undefined || fileSize(partial) === info.size) { lastError = undefined; break; }
        throw new Error(`connection closed at ${fileSize(partial)} of ${info.size} bytes`);
      } catch (err) {
        if (err instanceof ModelDownloadError) throw err;
        lastError = controller.signal.aborted ? new Error(`no data for ${idleTimeoutMs} ms`) : err;
        if (fileSize(partial) > offset) {
          await sleep(backoffMs);
        } else {
          failures++;
          if (failures <= retries) await sleep(Math.min(backoffMs * 2 ** (failures - 1), 30_000));
        }
      }
    }
    if (lastError !== undefined) {
      const got = fileSize(partial);
      throw new ModelDownloadError(
        `download of ${url} failed after ${attempts} attempts (${lastError instanceof Error ? lastError.message : String(lastError)}); ` +
        `${got} bytes kept in ${partial}, the next attempt resumes from there`,
        'network', partial,
      );
    }

    const got = fileSize(partial);
    if (info.size !== undefined && got !== info.size) {
      fs.rmSync(partial, { force: true });
      throw new ModelDownloadError(`size mismatch for ${url}: got ${got}, expected ${info.size}`, 'integrity');
    }
    let sha256Verified = false;
    if (info.sha256) {
      const actual = await sha256File(partial);
      if (actual !== info.sha256) {
        fs.rmSync(partial, { force: true });
        throw new ModelDownloadError(`sha256 mismatch for ${url}: got ${actual}, expected ${info.sha256}`, 'integrity');
      }
      sha256Verified = true;
    }
    fs.renameSync(partial, dest);
    fs.rmSync(metaPath, { force: true });
    return { path: dest, bytes: got, resumedFrom, sha256Verified };
  } finally {
    release();
  }
}
