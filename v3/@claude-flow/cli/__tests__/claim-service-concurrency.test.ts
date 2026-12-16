/**
 * The CLI claim service (`ruflo issues ...`) loaded claims.json, changed it
 * in memory and wrote it back with writeFileSync, without the claims.json.lock
 * that the claims_* MCP tools take. Eight `issues claim` processes for eight
 * different issues all reported success and left six claims; two processes
 * claiming the same issue both "won". It also left a claim's stealable entry
 * in place when the claim stopped being stealable, so claims_steal could take
 * an issue someone had just claimed.
 *
 * As in json-store-concurrency.test.ts, each racer is its own process: inside
 * one process the calls run one after another and would pass without the fix.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClaimService, type Claimant } from '../src/services/claim-service.js';
import { claimsTools } from '../src/mcp-tools/claims-tools.js';

const servicePath = pathToFileURL(resolve(__dirname, '..', 'src', 'services', 'claim-service.ts')).href;
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const agent = (agentId: string): Claimant => ({ type: 'agent', agentId, agentType: 'coder' });

const WORKER = `
const [servicePath, dir, method, argsJson] = process.argv.slice(2);
const { createClaimService } = await import(servicePath);
const service = createClaimService(dir);
await service.initialize();
process.stdout.write('ready\\n');
await new Promise((go) => process.stdin.once('data', go));
let result;
try { result = { ok: true, value: await service[method](...JSON.parse(argsJson)) }; }
catch (error) { result = { ok: false, error: String(error && error.message || error) }; }
process.stdout.write(JSON.stringify(result) + '\\n');
process.exit(0);
`;

let dir: string;
let worker: string;
const originalProjectCwd = process.env.CLAUDE_FLOW_CWD;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ruflo-claim-race-'));
  worker = join(dir, 'worker.mts');
  writeFileSync(worker, WORKER);
});

afterEach(() => {
  if (originalProjectCwd === undefined) delete process.env.CLAUDE_FLOW_CWD;
  else process.env.CLAUDE_FLOW_CWD = originalProjectCwd;
  rmSync(dir, { recursive: true, force: true });
});

/** Call service[method](...args) in one process per call, released together. */
async function race(calls: Array<{ method: string; args: unknown[] }>): Promise<any[]> {
  const children = calls.map(({ method, args }) => {
    const child = spawn(process.execPath, ['--import', tsxLoader, worker, servicePath, dir, method, JSON.stringify(args)],
      { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stderr!.on('data', (d) => { err += d; });
    const ready = new Promise<void>((res) => {
      child.stdout!.on('data', (d) => { out += d; if (out.startsWith('ready\n')) res(); });
    });
    const done = new Promise<any>((res, rej) => {
      child.on('exit', (code) => {
        const line = out.split('\n')[1];
        if (code !== 0 || !line) rej(new Error(`${method} worker exited ${code}: ${err.slice(-2000)}`));
        else res(JSON.parse(line));
      });
    });
    return { child, ready, done };
  });
  await Promise.all(children.map((c) => c.ready));
  for (const c of children) c.child.stdin!.write('go\n');
  return Promise.all(children.map((c) => c.done));
}

const stored = () => JSON.parse(readFileSync(join(dir, '.claude-flow', 'claims', 'claims.json'), 'utf8'));

describe('ClaimService under concurrent processes', () => {
  it('keeps every claim from 8 concurrent claims of different issues', async () => {
    const results = await race(Array.from({ length: 8 }, (_, i) => ({ method: 'claim', args: [`issue-${i}`, agent(`racer-${i}`)] })));
    expect(results.every((r) => r.ok && r.value.success)).toBe(true);
    expect(Object.keys(stored().claims).sort()).toEqual(Array.from({ length: 8 }, (_, i) => `issue-${i}`).sort());
  }, 60_000);

  it('lets exactly one of 4 concurrent claims of the same issue win', async () => {
    const results = await race(Array.from({ length: 4 }, (_, i) => ({ method: 'claim', args: ['issue-x', agent(`racer-${i}`)] })));
    const winners = results.filter((r) => r.ok && r.value.success);
    expect(winners).toHaveLength(1);
    expect(stored().claims['issue-x'].claimant.agentId).toBe(winners[0].value.claim.claimant.agentId);
  }, 60_000);

  it('keeps a claim made while another process updates a different one', async () => {
    const service = createClaimService(dir);
    await service.initialize();
    await service.claim('issue-a', agent('a'));
    const results = await race([
      ...Array.from({ length: 4 }, (_, i) => ({ method: 'updateProgress', args: ['issue-a', 10 * (i + 1)] })),
      ...Array.from({ length: 4 }, (_, i) => ({ method: 'claim', args: [`issue-${i}`, agent(`racer-${i}`)] })),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(Object.keys(stored().claims).sort()).toEqual(['issue-0', 'issue-1', 'issue-2', 'issue-3', 'issue-a']);
  }, 60_000);
});

describe('ClaimService stealable entries', () => {
  const steal = (issueId: string, stealer: string) => {
    process.env.CLAUDE_FLOW_CWD = dir;
    return claimsTools.find((t) => t.name === 'claims_steal')!.handler({ issueId, stealer }) as Promise<Record<string, any>>;
  };
  const markStealable = async (service: ReturnType<typeof createClaimService>, issueId: string) =>
    service.markStealable(issueId, { reason: 'overloaded', stealableAt: new Date(), progress: 0 });

  it('drops the entry when the issue is claimed again, so claims_steal refuses', async () => {
    const service = createClaimService(dir);
    await service.initialize();
    await service.claim('issue-s', agent('first'));
    await markStealable(service, 'issue-s');
    expect((await service.claim('issue-s', agent('second'))).success).toBe(true);

    expect(stored().stealable).toEqual({});
    const r = await steal('issue-s', 'agent:thief:coder');
    expect(r.success).toBe(false);
    expect(stored().claims['issue-s'].claimant.agentId).toBe('second');
  });

  it('drops the entry when the status leaves stealable', async () => {
    const service = createClaimService(dir);
    await service.initialize();
    for (const id of ['s1', 's2', 's3']) { await service.claim(id, agent('owner')); await markStealable(service, id); }
    await service.updateStatus('s1', 'active');
    await service.requestHandoff('s2', agent('owner'), agent('next'), 'busy');
    await service.requestReview('s3', [agent('reviewer')]);

    expect(stored().stealable).toEqual({});
    expect(await service.getStealable()).toEqual([]);
  });

  it('marks every stale claim stealable in one pass', async () => {
    const service = createClaimService(dir);
    await service.initialize();
    for (const id of ['old-1', 'old-2']) await service.claim(id, agent('owner'));
    await service.updateStatus('old-2', 'completed');
    const expired = await service.expireStale(-1);
    expect(expired.map((c) => c.issueId)).toEqual(['old-1']);
    expect(Object.keys(stored().stealable)).toEqual(['old-1']);
    expect(stored().claims['old-2'].status).toBe('completed');
  });
});
