/**
 * Explain why @huggingface/transformers could not be imported (#5347).
 *
 * Its Node build imports `onnxruntime-node` statically, so on a platform the
 * pinned onnxruntime-node release ships no prebuilt binding for (darwin-x64
 * since 1.2x), the import itself throws. Before this, the loader swallowed
 * that error and memory quietly ran on hash (mock) vectors.
 */

export interface TransformersImportDiagnosis {
  kind: 'missing-native-binding' | 'not-installed' | 'other';
  platform: string;
  message: string;
}

/** Platforms the current onnxruntime-node line is known to ship no binding for. */
export function isKnownUnsupportedNativeOnnxPlatform(platform: string, arch: string): boolean {
  return platform === 'darwin' && arch === 'x64';
}

export function classifyTransformersImportError(
  err: unknown,
  platform: string = process.platform,
  arch: string = process.arch,
): TransformersImportDiagnosis {
  // Loaders and test harnesses wrap the original error; read the cause chain.
  const parts: string[] = [];
  for (let e: unknown = err, depth = 0; e !== undefined && e !== null && depth < 5; depth++) {
    parts.push(e instanceof Error ? e.message : String(e));
    e = e instanceof Error ? (e as Error & { cause?: unknown }).cause : undefined;
  }
  const raw = parts.join(' <- ');
  const target = `${platform}-${arch}`;
  const missingBinding =
    /onnxruntime_binding\.node/.test(raw) ||
    (/onnxruntime-node/.test(raw) && /cannot find module|no such file|not found/i.test(raw));

  if (missingBinding) {
    const intelMac = isKnownUnsupportedNativeOnnxPlatform(platform, arch)
      ? 'onnxruntime-node ships no prebuilt binding for Intel Macs (darwin-x64). '
      : `onnxruntime-node has no prebuilt binding for ${target}. `;
    return {
      kind: 'missing-native-binding',
      platform: target,
      message:
        `@huggingface/transformers cannot load: ${intelMac}` +
        'No embedding model can run through it, so memory falls back to hash (mock) vectors with no semantic meaning. ' +
        'ruflo also tries @xenova/transformers, which falls back to WASM; installing @xenova/transformers@2.17.2 ' +
        'where ruflo can import it makes a model load on this platform (see ruvnet/ruflo#5347). ' +
        `Original error: ${raw}`,
    };
  }
  if (/Cannot find (package|module) '@huggingface\/transformers'/.test(raw) || (/ERR_MODULE_NOT_FOUND/.test(raw) && /@huggingface\/transformers/.test(raw))) {
    return { kind: 'not-installed', platform: target, message: '@huggingface/transformers is not installed' };
  }
  return { kind: 'other', platform: target, message: `@huggingface/transformers failed to import: ${raw}` };
}
