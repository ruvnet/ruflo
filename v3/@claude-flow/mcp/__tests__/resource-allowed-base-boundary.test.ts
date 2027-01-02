/**
 * `createFileResource({ allowedBasePaths })` compared resolved paths with a bare
 * `startsWith(resolvedBase)`, so a sibling directory that merely shared the
 * base's string prefix (e.g. `/srv/app-secret` for base `/srv/app`) was treated
 * as inside the allowlist. Check containment on a path-component boundary.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, sep } from 'node:path';
import { createFileResource } from '../src/resource-registry.js';

describe('createFileResource allowedBasePaths containment', () => {
  let root: string;
  let allowedDir: string;
  let siblingDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mcp-resource-base-'));
    allowedDir = join(root, 'app');
    siblingDir = join(root, 'app-secret');
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(allowedDir, 'ok.txt'), 'allowed');
    writeFileSync(join(siblingDir, 'secret.txt'), 'secret');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function readViaResource(filePath: string, allowedBasePaths: string[]): Promise<string> {
    const { resource, handler } = createFileResource('file:///resource', 'resource', filePath, {
      allowedBasePaths,
    });
    const [content] = await handler(resource.uri);
    return Buffer.from(content.blob ?? '', 'base64').toString('utf-8');
  }

  it('rejects a sibling directory sharing the allowed base as a string prefix', async () => {
    await expect(readViaResource(join(siblingDir, 'secret.txt'), [allowedDir])).rejects.toThrow(
      /outside allowed directories/,
    );
    await expect(
      readViaResource(join(siblingDir, 'secret.txt'), [allowedDir + sep]),
    ).rejects.toThrow(/outside allowed directories/);
  });

  it('accepts files inside the allowed base with or without a trailing separator', async () => {
    expect(await readViaResource(join(allowedDir, 'ok.txt'), [allowedDir])).toBe('allowed');
    expect(await readViaResource(join(allowedDir, 'ok.txt'), [allowedDir + sep])).toBe('allowed');
  });

  it('accepts files inside a filesystem-root base', async () => {
    expect(await readViaResource(join(allowedDir, 'ok.txt'), [parse(root).root])).toBe('allowed');
  });
});
