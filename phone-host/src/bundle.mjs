// Serves the phone's web bundle (the host screens) over the authenticated channel, using Orca's
// mobileWeb.bundle.* contract (src/main/runtime/rpc/methods/mobile-web-bundle.ts, MIT, see NOTICE).
// A path is matched exactly against the manifest, never joined from input, and every asset is
// hashed against the manifest before its bytes leave the host.
import { createHash } from 'node:crypto';
import { open, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

export const CHUNK_BYTES = 48 * 1024;
export const RANGE_BYTES = 384 * 1024;
export const BUNDLE_CAPABILITY = 'mobileWeb.bundle.v1';
const MAX_ASSETS = 256;
const MAX_ASSET_BYTES = 10 * 1024 * 1024;
const PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const gzipAsync = promisify(gzip);

export class BundleError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function portablePath(p) {
  return typeof p === 'string' && p.length <= 255 && PATH_RE.test(p)
    && p.split('/').every((s) => s !== '.' && s !== '..' && !s.endsWith('.'));
}

/** Content id the phone recomputes: sha256 of the path-sorted asset list in fixed key order. */
export function computeBuildId(assets) {
  const sorted = [...assets].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(({ path, sha256, byteLength, contentType }) => ({ path, sha256, byteLength, contentType }));
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

/**
 * Loads and checks a bundle directory (one holding manifest.json, index.html and assets/).
 * @param {string} dir
 */
export async function loadBundle(dir) {
  const root = await realpath(dir);
  const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  if (manifest?.schemaVersion !== 1) throw new Error('unsupported bundle manifest schema');
  if (!Array.isArray(manifest.assets) || manifest.assets.length === 0 || manifest.assets.length > MAX_ASSETS) throw new Error('bundle manifest has no usable asset list');
  for (const a of manifest.assets) {
    if (!portablePath(a.path) || !SHA_RE.test(a.sha256) || !Number.isInteger(a.byteLength) || a.byteLength < 0 || a.byteLength > MAX_ASSET_BYTES) {
      throw new Error(`bundle manifest has an invalid asset entry: ${String(a?.path).slice(0, 80)}`);
    }
  }
  if (computeBuildId(manifest.assets) !== manifest.buildId) throw new Error('bundle buildId does not match its assets');
  const verdicts = new Map();

  async function verify(asset) {
    let v = verdicts.get(asset.path);
    if (!v) {
      v = (async () => {
        const fh = await open(join(root, asset.path), 'r');
        try {
          const h = createHash('sha256');
          for await (const block of fh.createReadStream({ autoClose: false })) h.update(block);
          return h.digest('hex') === asset.sha256;
        } finally { await fh.close(); }
      })();
      verdicts.set(asset.path, v);
      v.catch(() => verdicts.delete(asset.path));
    }
    return v;
  }

  async function readWindow(params, windowBytes) {
    if (!params || typeof params !== 'object') throw new BundleError('mobile_web_bundle_asset_unknown');
    if (params.buildId !== manifest.buildId) throw new BundleError('mobile_web_bundle_build_changed');
    const asset = manifest.assets.find((a) => a.path === params.path);
    if (!asset) throw new BundleError('mobile_web_bundle_asset_unknown');
    const offset = params.offset;
    if (!Number.isInteger(offset) || offset < 0 || offset % windowBytes !== 0 || (offset > 0 && offset >= asset.byteLength)) {
      throw new BundleError('mobile_web_bundle_offset_invalid');
    }
    try {
      if (!(await verify(asset))) throw new Error('hash mismatch');
      const wanted = Math.min(windowBytes, Math.max(0, asset.byteLength - offset));
      const buf = Buffer.alloc(wanted);
      if (wanted > 0) {
        const fh = await open(join(root, asset.path), 'r');
        try {
          let filled = 0;
          while (filled < wanted) {
            const { bytesRead } = await fh.read(buf, filled, wanted - filled, offset + filled);
            if (bytesRead === 0) throw new Error('short read');
            filled += bytesRead;
          }
        } finally { await fh.close(); }
      }
      const header = { buildId: manifest.buildId, path: asset.path, offset, assetByteLength: asset.byteLength, sha256: asset.sha256, eof: offset + wanted >= asset.byteLength };
      return { header, data: buf };
    } catch (e) {
      if (e instanceof BundleError) throw e;
      throw new BundleError('mobile_web_bundle_asset_changed');
    }
  }

  return {
    root,
    buildId: manifest.buildId,
    manifestReply: () => ({ manifest, chunkBytes: CHUNK_BYTES, rangeBytes: RANGE_BYTES }),
    async chunk(params) {
      const { header, data } = await readWindow(params, CHUNK_BYTES);
      return { ...header, dataBase64: data.toString('base64') };
    },
    async range(params) {
      const { header, data } = await readWindow(params, RANGE_BYTES);
      let encoding = 'identity'; let bytes = data;
      if (data.length > 0) {
        const z = await gzipAsync(data, { level: 6 });
        if (z.length < data.length) { encoding = 'gzip'; bytes = z; }
      }
      return { ...header, encoding, dataBase64: bytes.toString('base64') };
    },
  };
}

/** The bundle shipped inside this package (bundle/), then a ruPro install if one is present. */
export const KNOWN_BUNDLE_DIRS = [
  fileURLToPath(new URL('../bundle', import.meta.url)),
  '/usr/lib/RuFlo/runtime/orcad/out/mobile-web',
];
