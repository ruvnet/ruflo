/**
 * #5348 — resumable embedding-model download.
 *
 * A real local HTTP server stands in for the Hub so Range/206, 200 restarts,
 * the 302 + X-Linked-* headers and dropped connections all go over a socket.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadFileResumable, ModelDownloadError, probeRemoteFile } from '../src/memory/model-download.js';
import { defaultWeightsFile, isSafeModelId, prefetchModelWeights } from '../src/memory/model-prefetch.js';

const BODY = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7919) % 251));
const SHA = createHash('sha256').update(BODY).digest('hex');

interface ServerBehaviour {
  /** Drop the connection after this many body bytes, for the next N GETs. */
  dropAfter?: number;
  dropTimes?: number;
  /** Ignore Range and always answer 200. */
  noRange?: boolean;
  /** Advertise this sha256 instead of the real one. */
  sha?: string;
  /** Advertise this content (served as `config.json`). */
  config?: string;
  /** Once the drops are used up, answer every GET with this status. */
  failStatus?: number;
  /** Answer requests under /hub/ with this status (e.g. a gated model's 401). */
  hubStatus?: number;
}

let server: http.Server;
let base = '';
let behaviour: ServerBehaviour = {};
const rangeHeaders: Array<string | undefined> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? '';
    if (behaviour.hubStatus && url.startsWith('/hub/')) { res.writeHead(behaviour.hubStatus); res.end(); return; }
    if (url.endsWith('/config.json')) {
      const cfg = behaviour.config ?? '{"model_type":"bert"}';
      res.writeHead(200, { 'content-length': Buffer.byteLength(cfg) });
      res.end(req.method === 'HEAD' ? undefined : cfg);
      return;
    }
    if (url.startsWith('/hub/')) {
      // Hub resolve URL: redirect to the CDN with the LFS metadata headers.
      res.writeHead(302, {
        location: `${base}/cdn${url.slice(4)}`,
        'x-linked-size': String(BODY.length),
        'x-linked-etag': `"${behaviour.sha ?? SHA}"`,
      });
      res.end();
      return;
    }
    if (!url.startsWith('/cdn/') || !url.endsWith('model.onnx')) { res.writeHead(404); res.end(); return; }
    if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': BODY.length }); res.end(); return; }
    rangeHeaders.push(req.headers.range);
    const m = /bytes=(\d+)-/.exec(req.headers.range ?? '');
    const start = m && !behaviour.noRange ? Number(m[1]) : 0;
    const slice = BODY.subarray(start);
    if (behaviour.failStatus && !((behaviour.dropTimes ?? 0) > 0)) { res.writeHead(behaviour.failStatus); res.end(); return; }
    res.writeHead(start > 0 ? 206 : 200, {
      'content-length': slice.length,
      ...(start > 0 ? { 'content-range': `bytes ${start}-${BODY.length - 1}/${BODY.length}` } : {}),
    });
    if (behaviour.dropAfter !== undefined && (behaviour.dropTimes ?? 0) > 0) {
      behaviour.dropTimes = (behaviour.dropTimes ?? 0) - 1;
      res.write(slice.subarray(0, behaviour.dropAfter), () => setTimeout(() => res.socket?.end(), 30));
      return;
    }
    res.end(slice);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'ruflo-5348-'));
  behaviour = {};
  rangeHeaders.length = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const fast = { backoffMs: 1, idleTimeoutMs: 2_000 };

describe('probeRemoteFile', () => {
  it('reads size and sha256 from the Hub redirect headers', async () => {
    const info = await probeRemoteFile(`${base}/hub/m/onnx/model.onnx`);
    expect(info).toEqual({ status: 200, size: BODY.length, sha256: SHA });
  });
  it('falls back to Content-Length on a plain server', async () => {
    const info = await probeRemoteFile(`${base}/cdn/m/onnx/model.onnx`);
    expect(info.size).toBe(BODY.length);
    expect(info.sha256).toBeUndefined();
  });
});

describe('downloadFileResumable', () => {
  it('downloads, verifies sha256 and renames into place', async () => {
    const dest = join(dir, 'model.onnx');
    const r = await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, fast);
    expect(r.sha256Verified).toBe(true);
    expect(fs.readFileSync(dest).equals(BODY)).toBe(true);
    expect(fs.existsSync(`${dest}.partial`)).toBe(false);
    expect(fs.existsSync(`${dest}.lock`)).toBe(false);
  });

  it('resumes with a Range request after the connection drops', async () => {
    behaviour = { dropAfter: 50_000, dropTimes: 2 };
    const dest = join(dir, 'model.onnx');
    await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, fast);
    expect(fs.readFileSync(dest).equals(BODY)).toBe(true);
    // How many bytes survive each drop depends on socket timing, so check the
    // shape: a fresh request, then resumes from strictly increasing offsets.
    expect(rangeHeaders[0]).toBeUndefined();
    const starts = rangeHeaders.slice(1).map((h) => Number(/bytes=(\d+)-/.exec(h ?? '')?.[1]));
    expect(starts.length).toBeGreaterThanOrEqual(1);
    starts.forEach((s, i) => expect(s).toBeGreaterThan(i === 0 ? 0 : starts[i - 1]));
  });

  it('does not count attempts that made progress against the retry budget', async () => {
    behaviour = { dropAfter: 20_000, dropTimes: 6 };
    const dest = join(dir, 'model.onnx');
    await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, { ...fast, retries: 1 });
    expect(fs.readFileSync(dest).equals(BODY)).toBe(true);
  });

  it('keeps the partial file when retries run out and resumes on the next call', async () => {
    behaviour = { dropAfter: 30_000, dropTimes: 1, failStatus: 503 };
    const dest = join(dir, 'model.onnx');
    const err = await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, { ...fast, retries: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(ModelDownloadError);
    expect((err as ModelDownloadError).code).toBe('network');
    expect((err as Error).message).toMatch(/HTTP 503.*\d+ bytes kept in .*model\.onnx\.partial/);
    const kept = fs.statSync(`${dest}.partial`).size;
    expect(kept).toBeGreaterThan(0);

    behaviour = {};
    const r = await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, fast);
    expect(r.resumedFrom).toBe(kept);
    expect(rangeHeaders.at(-1)).toBe(`bytes=${kept}-`);
    expect(fs.readFileSync(dest).equals(BODY)).toBe(true);
  });

  it('restarts from zero (no append) when the server ignores Range', async () => {
    behaviour = { dropAfter: 40_000, dropTimes: 1, noRange: true };
    const dest = join(dir, 'model.onnx');
    await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, fast);
    expect(fs.readFileSync(dest).equals(BODY)).toBe(true);
  });

  it('deletes the partial and fails on a sha256 mismatch', async () => {
    behaviour = { sha: 'a'.repeat(64) };
    const dest = join(dir, 'model.onnx');
    const err = await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, fast).catch((e) => e);
    expect((err as ModelDownloadError).code).toBe('integrity');
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.partial`)).toBe(false);
  });

  it('discards a partial that belongs to a different remote version', async () => {
    const dest = join(dir, 'model.onnx');
    fs.writeFileSync(`${dest}.partial`, Buffer.alloc(1000, 9));
    fs.writeFileSync(`${dest}.partial.json`, JSON.stringify({ size: BODY.length, sha256: 'b'.repeat(64) }));
    await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, fast);
    expect(rangeHeaders).toEqual([undefined]);
    expect(fs.readFileSync(dest).equals(BODY)).toBe(true);
  });

  it('refuses while another process holds a fresh lock, and takes over a stale one', async () => {
    const dest = join(dir, 'model.onnx');
    fs.writeFileSync(`${dest}.lock`, '1 now');
    const err = await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, fast).catch((e) => e);
    expect((err as ModelDownloadError).code).toBe('busy');

    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(`${dest}.lock`, old, old);
    await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, fast);
    expect(fs.existsSync(dest)).toBe(true);
  });

  it('takes over a fresh lock whose owner on this host is dead (SIGKILLed download)', async () => {
    const dest = join(dir, 'model.onnx');
    // PIDs this large are never handed out (pid_max is at most 2^22).
    fs.writeFileSync(`${dest}.lock`, `99999999 ${hostname()} now\n`);
    fs.writeFileSync(`${dest}.partial`, BODY.subarray(0, 70_000));
    fs.writeFileSync(`${dest}.partial.json`, JSON.stringify({ size: BODY.length, sha256: SHA }));
    const r = await downloadFileResumable(`${base}/hub/m/onnx/model.onnx`, dest, fast);
    expect(r.resumedFrom).toBe(70_000);
    expect(rangeHeaders).toEqual(['bytes=70000-']);
    expect(fs.readFileSync(dest).equals(BODY)).toBe(true);
  });

  it('reports a missing file as not-found without retrying', async () => {
    const err = await downloadFileResumable(`${base}/cdn/m/onnx/other.onnx`, join(dir, 'x'), fast).catch((e) => e);
    expect((err as ModelDownloadError).code).toBe('not-found');
  });
});

describe('prefetchModelWeights', () => {
  const env = () => ({ remoteHost: `${base}/hub/`, remotePathTemplate: '{model}/resolve/{revision}/' });

  it('writes the weights where transformers.js looks for them (<cacheDir>/<model>/<file>)', async () => {
    // config.json is served under /hub/... directly by the test server.
    const r = await prefetchModelWeights({ modelId: 'Xenova/test-model', cacheDir: dir, source: '@huggingface/transformers', env: env(), download: fast });
    expect(r.status).toBe('downloaded');
    expect(fs.readFileSync(join(dir, 'Xenova', 'test-model', 'onnx', 'model.onnx')).equals(BODY)).toBe(true);
    expect(fs.existsSync(join(dir, 'Xenova', 'test-model', 'config.json'))).toBe(true);

    const again = await prefetchModelWeights({ modelId: 'Xenova/test-model', cacheDir: dir, source: '@huggingface/transformers', env: env(), download: fast });
    expect(again.status).toBe('cached');
  });

  it('leaves a refused (e.g. gated, 401) model to the library instead of blocking it', async () => {
    behaviour = { hubStatus: 401 };
    const r = await prefetchModelWeights({ modelId: 'Org/gated', cacheDir: dir, source: '@huggingface/transformers', env: env(), download: fast });
    expect(r).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/401/) });
  });

  it('skips when the library env has no remote host (mocked transformers)', async () => {
    const r = await prefetchModelWeights({ modelId: 'Xenova/x', cacheDir: dir, source: '@huggingface/transformers', env: {} });
    expect(r.status).toBe('skipped');
  });

  it('skips when offline or remote models are disabled', async () => {
    const r1 = await prefetchModelWeights({ modelId: 'Xenova/x', cacheDir: dir, source: '@huggingface/transformers', env: { ...env(), allowRemoteModels: false } });
    expect(r1.status).toBe('skipped');
    process.env.HF_HUB_OFFLINE = '1';
    try {
      const r2 = await prefetchModelWeights({ modelId: 'Xenova/x', cacheDir: dir, source: '@huggingface/transformers', env: env() });
      expect(r2.reason).toMatch(/HF_HUB_OFFLINE/);
    } finally {
      delete process.env.HF_HUB_OFFLINE;
    }
  });

  it('skips when the model config selects a non-fp32 dtype', async () => {
    behaviour = { config: JSON.stringify({ 'transformers.js_config': { dtype: 'q8' } }) };
    const r = await prefetchModelWeights({ modelId: 'Xenova/q', cacheDir: dir, source: '@huggingface/transformers', env: env(), download: fast });
    expect(r).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/dtype/) });
    expect(fs.existsSync(join(dir, 'Xenova', 'q', 'onnx', 'model.onnx'))).toBe(false);
  });

  it('rejects model ids that could escape the cache dir', () => {
    expect(isSafeModelId('Xenova/all-MiniLM-L6-v2')).toBe(true);
    expect(isSafeModelId('../etc')).toBe(false);
    expect(isSafeModelId('a/../../b')).toBe(false);
    expect(isSafeModelId('/abs/path')).toBe(false);
  });

  it('picks the file each library loads by default', () => {
    expect(defaultWeightsFile('@huggingface/transformers')).toBe('onnx/model.onnx');
    expect(defaultWeightsFile('@xenova/transformers')).toBe('onnx/model_quantized.onnx');
  });
});
