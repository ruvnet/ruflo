/**
 * `ruflo verify` derived the witness signing key from the manifest's own
 * public gitCommit, so whoever could change the manifest could re-sign it, and
 * the command still reported "the signed witness manifest". It now labels such
 * signatures self-attested, can pin a release key (--public-key or
 * RUFLO_WITNESS_PUBLIC_KEY, the model plugins/ruflo-core/scripts/witness/
 * verify.mjs adopted in #4326), and fetches from main by default, as its own
 * example says.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { output } from '../src/output.js';
import { verifyCommand } from '../src/commands/verify.js';

const MARKER = 'fix-marker: issue-1234';
const BODY = `module.exports = 1;\n// ${MARKER}\n`;
const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

function witness(opts: { seed?: Buffer; authenticity?: string; gitCommit?: string; fileSha?: string } = {}) {
  const gitCommit = opts.gitCommit ?? 'deadbeef'.repeat(5);
  const manifest = {
    schema: 'ruflo-witness/v1', issuedAt: '2026-12-16T00:00:00.000Z', gitCommit, branch: 'main', releases: {},
    summary: { totalFixes: 1, verified: 1, failed: 0 },
    fixes: [{ id: '#1234', desc: 'example fix', file: 'fixed.js', sha256: opts.fileSha ?? sha256(BODY), marker: MARKER, markerVerified: true }],
  };
  const manifestHash = sha256(JSON.stringify(manifest));
  const seed = opts.seed ?? createHash('sha256').update(gitCommit + ':ruflo-witness/v1').digest();
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const integrity: Record<string, string> = {
    manifestHashAlgo: 'sha256', manifestHash, signatureAlgo: 'ed25519', publicKey,
    signature: sign(null, Buffer.from(manifestHash, 'hex'), key).toString('hex'),
    seedDerivation: opts.seed ? 'env:RUFLO_WITNESS_SEED' : "sha256(gitCommit + ':ruflo-witness/v1')",
  };
  if (opts.authenticity) integrity.authenticity = opts.authenticity;
  return { manifest, integrity };
}

const releaseSeed = randomBytes(32);
const released = witness({ seed: releaseSeed, authenticity: 'external-key', gitCommit: 'cafebabe'.repeat(5) });
const releaseKey = released.integrity.publicKey;
const wrongKey = 'ab'.repeat(32);
/** Anyone can make this: the signing key comes from a commit id they chose. */
const forged = witness();

let dir = '';
let cwd = '';
beforeEach(() => {
  cwd = process.cwd();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ruflo-verify-')));
  writeFileSync(join(dir, 'fixed.js'), BODY);
  process.chdir(dir);
  vi.stubEnv('RUFLO_WITNESS_PUBLIC_KEY', '');
});
afterEach(() => {
  process.chdir(cwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

async function run(flags: Record<string, unknown>, w?: object) {
  if (w) writeFileSync(join(dir, 'witness.json'), JSON.stringify(w));
  const lines: string[] = [];
  const o = output as unknown as Record<string, unknown>;
  for (const k of ['writeln', 'printSuccess', 'printError', 'printWarning', 'printInfo']) {
    if (typeof o[k] === 'function') vi.spyOn(o as never, k as never).mockImplementation(((m: unknown = '') => { lines.push(String(m)); }) as never);
  }
  let json: any;
  vi.spyOn(output, 'printJson').mockImplementation(((v: unknown) => { json = v; }) as never);
  const ctx = { args: [], flags: { _: [], ...(w ? { manifest: join(dir, 'witness.json') } : {}), ...flags }, cwd: dir, interactive: false };
  const result = await verifyCommand.action!(ctx as never);
  // eslint-disable-next-line no-control-regex
  return { result, text: lines.join('\n').replace(/\x1b\[[0-9;]*m/g, ''), json };
}
const failed = (r: { success: boolean; exitCode?: number }) => !r.success && r.exitCode === 1;

describe('a manifest anyone can re-sign', () => {
  it('is reported as self-attested, not as a signed proof of who made it', async () => {
    const { result, text } = await run({}, forged);
    expect(result.success).toBe(true);
    expect(text).toContain('self-attested');
    expect(text).toMatch(/not (proof of )?(who|authorship)/i);
    expect(text).not.toContain('signed witness manifest');
  });

  it('says so in --json output', async () => {
    const { json } = await run({ json: true }, forged);
    expect(json.signature.authenticity).toBe('self-attested');
    expect(json.signature.pinnedKeyConfigured).toBe(false);
  });

  it('fails once a release key is pinned with --public-key', async () => {
    const { result, json } = await run({ json: true, 'public-key': releaseKey }, forged);
    expect(failed(result)).toBe(true);
    expect(json.ok).toBe(false);
    expect(json.signature.pinnedKeyMatches).toBe(false);
  });

  it('fails once a release key is pinned with RUFLO_WITNESS_PUBLIC_KEY', async () => {
    vi.stubEnv('RUFLO_WITNESS_PUBLIC_KEY', releaseKey);
    const { result } = await run({}, forged);
    expect(failed(result)).toBe(true);
  });
});

describe('a manifest signed with a release key', () => {
  it('fails closed while no key is pinned, and says how to pin one', async () => {
    const { result, text } = await run({}, released);
    expect(failed(result)).toBe(true);
    expect(text).toContain('--public-key');
  });

  it('passes with the pinned key', async () => {
    const { result, json } = await run({ json: true, publicKey: releaseKey }, released);
    expect(result.success).toBe(true);
    expect(json.signature.authenticity).toBe('external-key');
    expect(json.signature.pinnedKeyMatches).toBe(true);
  });

  it('--public-key takes precedence over RUFLO_WITNESS_PUBLIC_KEY', async () => {
    vi.stubEnv('RUFLO_WITNESS_PUBLIC_KEY', wrongKey);
    expect((await run({ 'public-key': releaseKey }, released)).result.success).toBe(true);
    vi.stubEnv('RUFLO_WITNESS_PUBLIC_KEY', releaseKey);
    expect(failed((await run({ 'public-key': wrongKey }, released)).result)).toBe(true);
  });
});

describe('the summary line', () => {
  it('does not say the installed files match when they drifted', async () => {
    const { result, text } = await run({}, witness({ fileSha: sha256('another build') }));
    expect(result.success).toBe(true);
    expect(text).toMatch(/1 drifted/);
    expect(text).not.toMatch(/match(es)? the (signed )?witness manifest/);
  });
});

describe('the default manifest source', () => {
  it('is main, as the command example says', async () => {
    expect(verifyCommand.options?.find(o => o.name === 'branch')?.default).toBe('main');
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      urls.push(String(url));
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    }));
    const { result, text } = await run({});
    expect(urls).toEqual(['https://raw.githubusercontent.com/ruvnet/ruflo/main/verification.md.json']);
    expect(failed(result)).toBe(true);
    expect(text).toMatch(/--branch|--manifest/);
  });
});
