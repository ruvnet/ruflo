/**
 * SECURITY (Windows): a UNC or device path from MCP tool input reached the
 * filesystem before any containment check — `realpathSync`/`lstatSync` in
 * path-containment, `lstatSync` in dbPathError (which then allowed it),
 * `openSync` in the rure tools (validatePath accepts UNC, see #2352), the
 * agentbbs basePath and the coverage project root. Touching `\\host\share`
 * makes Windows connect to that host over SMB and offer the user's NTLM
 * credentials.
 *
 * Every such path is now refused from the string alone. The fs mock below
 * records any call that still gets one, and never lets it out to the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const net = vi.hoisted(() => {
  const seen: string[] = [];
  const isUnc = (a: unknown) => typeof a === 'string' && /^[\\/]{2}/.test(a);
  function wrap(real: Record<string, any>) {
    const out: Record<string, any> = { ...real };
    for (const [name, fn] of Object.entries(real)) {
      if (typeof fn !== 'function' || /^[A-Z]/.test(name)) continue;
      const guarded = function (this: unknown, ...args: unknown[]) {
        const hit = args.slice(0, 2).find(isUnc);
        if (hit !== undefined) {
          seen.push(`${name}(${String(hit)})`);
          throw Object.assign(new Error(`ENOENT: blocked by test: ${name}`), { code: 'ENOENT' });
        }
        return fn.apply(this, args);
      };
      out[name] = Object.assign(guarded, fn);
    }
    out.default = out;
    return out;
  }
  return { seen, wrap };
});
vi.mock('node:fs', async (importOriginal) => net.wrap(await importOriginal()));
vi.mock('fs', async (importOriginal) => net.wrap(await importOriginal()));
vi.mock('../src/memory/memory-initializer.js', () => ({
  storeEntry: vi.fn(), listEntries: vi.fn(), searchEntries: vi.fn(), getEntry: vi.fn(), deleteEntry: vi.fn(),
  initializeMemoryDatabase: vi.fn(), checkMemoryInitialization: vi.fn(async () => ({ initialized: true })),
}));

const { containedReadPath, containedWritePath, dbPathError } = await import('../src/mcp-tools/path-containment.js');
const { validatePath, validateLocalPath } = await import('../src/mcp-tools/validate-input.js');
const { rureTools } = await import('../src/mcp-tools/rure-tools.js');
const { memoryTools } = await import('../src/mcp-tools/memory-tools.js');
const { agentbbsTools } = await import('../src/mcp-tools/agentbbs-tools.js');
const { coverageGaps } = await import('../src/ruvector/coverage-router.js');

const NETWORK = [
  '\\\\attacker\\share\\x.json',
  '//attacker/share/x.json',
  '/\\attacker\\share\\x.json',
  '\\\\?\\UNC\\attacker\\share\\x.json',
  '\\\\.\\pipe\\x.json',
];

const originalCwd = process.env.CLAUDE_FLOW_CWD;
let project: string;
beforeEach(() => {
  net.seen.length = 0;
  project = mkdtempSync(join(tmpdir(), 'ruflo-unc-'));
  process.env.CLAUDE_FLOW_CWD = project;
});
afterEach(() => {
  if (originalCwd === undefined) delete process.env.CLAUDE_FLOW_CWD;
  else process.env.CLAUDE_FLOW_CWD = originalCwd;
  rmSync(project, { recursive: true, force: true });
});

describe('network and device paths never reach the filesystem', () => {
  it.each(NETWORK)('containedWritePath and containedReadPath refuse %s', (p) => {
    expect(containedWritePath(p)).toBeNull();
    expect(containedReadPath(p)).toBeNull();
    expect(net.seen).toEqual([]);
  });

  it.each(NETWORK.map((p) => p.replace(/x\.json$/, 'm.db')))('dbPathError refuses %s', (p) => {
    expect(dbPathError(p)).toMatch(/network or device/);
    expect(net.seen).toEqual([]);
  });

  it.each(NETWORK)('validateLocalPath refuses %s', (p) => {
    const v = validateLocalPath(p, 'path');
    expect(v.valid).toBe(false);
    expect(v.error).toMatch(/network or device/);
  });

  it('validatePath still accepts a UNC path (#2352: hook events from a project on a share)', () => {
    expect(validatePath('\\\\server\\share\\file.txt', 'filePath').valid).toBe(true);
  });

  it('rure_analyze_binary refuses a network path without opening it', async () => {
    const r = await rureTools.find((t) => t.name === 'rure_analyze_binary')!.handler({ path: NETWORK[0] });
    expect(JSON.stringify(r)).toMatch(/network or device/);
    expect(net.seen).toEqual([]);
  });

  it('memory_import refuses a network inputPath', async () => {
    const r = await memoryTools.find((t) => t.name === 'memory_import')!.handler({ inputPath: NETWORK[0] }) as Record<string, unknown>;
    expect(r.error).toBeTruthy();
    expect(net.seen).toEqual([]);
  });

  it('federation_bbs_identity refuses a network basePath', async () => {
    const identity = agentbbsTools.find((t) => t.name === 'federation_bbs_identity')!;
    await expect(identity.handler({ basePath: NETWORK[0] })).rejects.toThrow(/network or device/);
    expect(net.seen).toEqual([]);
  });

  it('coverage tools do not look for coverage files on a network project root', async () => {
    const r = await coverageGaps({ projectRoot: NETWORK[1] });
    expect(r.totalGaps).toBe(0);
    expect(net.seen).toEqual([]);
  });

  it('a local path inside the project still resolves', () => {
    expect(containedWritePath('out.json')).not.toBeNull();
    expect(validatePath('src/index.ts', 'path').valid).toBe(true);
  });
});
