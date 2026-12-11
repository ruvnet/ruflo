/**
 * Prefetch an embedding model's ONNX weights into transformers.js's file
 * cache with a resumable download (#5348), so the pipeline that follows reads
 * them from disk instead of streaming hundreds of MB in one request.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { downloadFileResumable, ModelDownloadError, type DownloadOptions } from './model-download.js';

export type TransformersSource = '@huggingface/transformers' | '@xenova/transformers';

/** The subset of transformers.js's `env` object this module reads. */
export interface TransformersEnvLike {
  remoteHost?: unknown;
  remotePathTemplate?: unknown;
  allowRemoteModels?: unknown;
}

export interface PrefetchResult {
  status: 'cached' | 'downloaded' | 'skipped';
  file?: string;
  reason?: string;
}

/** `owner/name` (or a bare name) using Hub-legal characters only — no path traversal. */
export function isSafeModelId(id: string): boolean {
  return /^[A-Za-z0-9][\w.-]*(\/[A-Za-z0-9][\w.-]*)?$/.test(id) && !id.split('/').some((s) => s === '..' || s === '.');
}

/**
 * The weights file each library loads by default on Node: @huggingface/transformers
 * defaults to fp32 (`model.onnx`); @xenova/transformers defaults to quantized.
 */
export function defaultWeightsFile(source: TransformersSource): string {
  return source === '@xenova/transformers' ? 'onnx/model_quantized.onnx' : 'onnx/model.onnx';
}

function remoteUrl(env: TransformersEnvLike, modelId: string, file: string): string {
  const host = String(env.remoteHost).replace(/\/+$/, '');
  const tmpl = String(env.remotePathTemplate)
    .replaceAll('{model}', modelId)
    .replaceAll('{revision}', 'main')
    .replace(/^\/+/, '').replace(/\/+$/, '');
  return `${host}/${tmpl}/${file}`;
}

function offline(env: TransformersEnvLike): string | undefined {
  if (env.allowRemoteModels === false) return 'remote models disabled (env.allowRemoteModels=false)';
  for (const k of ['HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE']) {
    if (process.env[k] === '1' || process.env[k] === 'true') return `${k} is set`;
  }
  if (process.env.RUFLO_MODEL_PREFETCH === '0') return 'RUFLO_MODEL_PREFETCH=0';
  return undefined;
}

/**
 * A model whose config asks transformers.js for a non-default dtype loads a
 * different file; prefetching `model.onnx` for it would waste the download.
 */
function configOverridesDtype(configPath: string): boolean {
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { 'transformers.js_config'?: { dtype?: unknown } };
    const dtype = cfg['transformers.js_config']?.dtype;
    return dtype !== undefined && dtype !== 'fp32';
  } catch {
    return false;
  }
}

/**
 * Make sure `<cacheDir>/<modelId>/<weights file>` exists, downloading it
 * resumably when it does not. Returns `skipped` when the library's env does
 * not describe a remote host (mocked or custom builds) or the user is offline.
 * Throws ModelDownloadError when a needed download fails.
 */
export async function prefetchModelWeights(args: {
  modelId: string;
  cacheDir: string;
  source: TransformersSource;
  env: TransformersEnvLike | undefined;
  download?: DownloadOptions;
}): Promise<PrefetchResult> {
  const { modelId, cacheDir, source, env } = args;
  if (!env || typeof env.remoteHost !== 'string' || typeof env.remotePathTemplate !== 'string') {
    return { status: 'skipped', reason: 'transformers env has no remote host' };
  }
  const why = offline(env);
  if (why) return { status: 'skipped', reason: why };
  if (!isSafeModelId(modelId)) return { status: 'skipped', reason: `not a Hub model id: ${modelId}` };

  const modelDir = path.resolve(cacheDir, modelId);
  if (!modelDir.startsWith(path.resolve(cacheDir) + path.sep)) {
    return { status: 'skipped', reason: `model id escapes the cache dir: ${modelId}` };
  }

  const file = defaultWeightsFile(source);
  const dest = path.join(modelDir, ...file.split('/'));
  if (fs.existsSync(dest)) return { status: 'cached', file: dest };

  if (source === '@huggingface/transformers') {
    const configPath = path.join(modelDir, 'config.json');
    if (!fs.existsSync(configPath)) {
      try {
        await downloadFileResumable(remoteUrl(env, modelId, 'config.json'), configPath, args.download);
      } catch (err) {
        const skip = libraryShouldTry(err);
        if (skip) return { status: 'skipped', reason: skip };
        throw err;
      }
    }
    if (configOverridesDtype(configPath)) {
      return { status: 'skipped', reason: 'model config selects a non-fp32 dtype' };
    }
  }

  try {
    await downloadFileResumable(remoteUrl(env, modelId, file), dest, args.download);
  } catch (err) {
    const skip = libraryShouldTry(err);
    if (skip) return { status: 'skipped', reason: skip };
    throw err;
  }
  return { status: 'downloaded', file: dest };
}

/**
 * Errors the library may still get past: no such file (weights under another
 * name) or an HTTP refusal (gated/private models need the token the library
 * sends and this prefetch does not; a mirror may reject HEAD). Network and
 * integrity failures are not among them: the library would restart from zero.
 */
function libraryShouldTry(err: unknown): string | undefined {
  if (err instanceof ModelDownloadError && (err.code === 'not-found' || err.code === 'http')) {
    return `prefetch declined (${err.message})`;
  }
  return undefined;
}
