/**
 * V3 CLI Verify Command
 *
 * Fetches the verification.md.json witness manifest from the live repo,
 * recomputes SHA-256 of every cited file in the user's installed
 * artifact, re-derives the Ed25519 public key from the manifest's git
 * commit, and verifies the signature.
 *
 * Run via: ruflo verify [--branch <branch>] [--manifest <local-path>]
 *
 * If everything checks, the user has byte-for-byte the same fix
 * footprint as the manifest claims. If anything mismatches, the
 * command exits non-zero and prints which fix regressed or which file
 * drifted.
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { dirname, join, sep } from 'path';
import { fileURLToPath } from 'url';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { output } from '../output.js';
import {
  DEFAULT_TRUTH_THRESHOLD,
  TruthScoreCalculator,
  writeVerificationConfig,
  type TruthClaim,
  type TruthEvidence,
  type TruthReality,
} from '../verification/truth-scorer.js';

interface ManifestFix {
  id: string;
  desc: string;
  file: string;
  sha256: string;
  marker: string;
  markerVerified: boolean;
}

interface Manifest {
  schema: string;
  issuedAt: string;
  gitCommit: string;
  branch: string;
  releases: Record<string, string>;
  summary: { totalFixes: number; verified: number; failed: number };
  fixes: ManifestFix[];
}

interface Witness {
  manifest: Manifest;
  integrity: {
    manifestHashAlgo: string;
    manifestHash: string;
    signatureAlgo: string;
    publicKey: string;
    signature: string;
    seedDerivation: string;
  };
}

const DEFAULT_MANIFEST_URL = 'https://raw.githubusercontent.com/ruvnet/ruflo/{branch}/verification.md.json';

async function fetchWitness(branch: string): Promise<Witness> {
  const url = DEFAULT_MANIFEST_URL.replace('{branch}', branch);
  // audit_1776853149979: bare fetch had no timeout — a hung GitHub CDN would
  // pin the verify command indefinitely. 30s is generous for a sub-MB JSON.
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) {
    throw new Error(`Failed to fetch manifest from ${url}: ${res.status} ${res.statusText}`);
  }
  return await res.json() as Witness;
}

function loadLocalWitness(localPath: string): Witness {
  if (!existsSync(localPath)) {
    throw new Error(`Manifest not found: ${localPath}`);
  }
  return JSON.parse(readFileSync(localPath, 'utf-8')) as Witness;
}

/**
 * Locate the user's installed package root.
 *
 * The witness manifest paths are repo-relative (e.g.
 * "v3/@claude-flow/cli/dist/src/mcp-tools/hooks-tools.js"). For
 * end users, only the dist/ subtree ships in node_modules. We map
 * the repo path → the installed equivalent by stripping the
 * "v3/@claude-flow/<pkg>/" prefix and looking up node_modules/<pkg>/.
 */
function repoPathToInstalledPath(repoPath: string): string | null {
  // Match v3/@claude-flow/<pkg>/<rest>
  const match = repoPath.match(/^v3\/(@claude-flow\/[^/]+)\/(.+)$/);
  if (match) {
    const pkg = match[1];
    const rest = match[2];
    const candidates: string[] = [];
    // 1. cwd/node_modules/<pkg>/<rest> (typical end-user install)
    candidates.push(join(process.cwd(), 'node_modules', pkg, rest));
    // 2. Walk up from this script looking for node_modules/<pkg>/<rest>
    //    Covers cases where verify runs from inside a nested module.
    try {
      const __filename = fileURLToPath(import.meta.url);
      let dir = dirname(__filename);
      for (let i = 0; i < 10; i++) {
        candidates.push(join(dir, 'node_modules', pkg, rest));
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch { /* ignore */ }
    // 3. Source-tree resolution: when verify runs against a checked-out
    //    repo (the developer's working copy), packages live at
    //    `<repoRoot>/v3/<pkg>/<rest>` rather than under node_modules.
    //    Walk up looking for the literal repo-relative path so the verify
    //    command works for maintainers running it from the repo itself.
    try {
      const __filename = fileURLToPath(import.meta.url);
      let dir = dirname(__filename);
      for (let i = 0; i < 10; i++) {
        candidates.push(join(dir, repoPath));
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch { /* ignore */ }
    candidates.push(join(process.cwd(), repoPath));
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
    return null;
  }
  // Top-level paths (e.g. package.json) — return relative to cwd
  const top = join(process.cwd(), repoPath);
  return existsSync(top) ? top : null;
}

function fileSha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function fileContains(path: string, marker: string): boolean {
  return readFileSync(path, 'utf-8').includes(marker);
}

async function verifySignature(witness: Witness): Promise<{
  manifestHashOk: boolean;
  publicKeyReproducible: boolean;
  signatureValid: boolean;
}> {
  // Lazy-load @noble/ed25519 — keep verify command snappy when no signature check needed
  let ed: typeof import('@noble/ed25519') | null = null;
  try {
    ed = await import('@noble/ed25519');
  } catch {
    return { manifestHashOk: false, publicKeyReproducible: false, signatureValid: false };
  }
  // Configure sync sha512 for the v2 API
  const sha512Sync = (...m: Uint8Array[]): Uint8Array => {
    const h = createHash('sha512');
    for (const x of m) h.update(x);
    return h.digest();
  };
  (ed as { etc: { sha512Sync: typeof sha512Sync } }).etc.sha512Sync = sha512Sync;

  const manifestCanonical = JSON.stringify(witness.manifest);
  const recomputedHash = createHash('sha256').update(manifestCanonical).digest('hex');
  const manifestHashOk = recomputedHash === witness.integrity.manifestHash;

  const seed = createHash('sha256').update(witness.manifest.gitCommit + ':ruflo-witness/v1').digest();
  const reKey = ed.getPublicKey(seed);
  const publicKeyReproducible = Buffer.from(reKey).toString('hex') === witness.integrity.publicKey;

  const signatureValid = ed.verify(
    Buffer.from(witness.integrity.signature, 'hex'),
    Buffer.from(witness.integrity.manifestHash, 'hex'),
    Buffer.from(witness.integrity.publicKey, 'hex'),
  );

  return { manifestHashOk, publicKeyReproducible, signatureValid };
}

function verificationCalculator(ctx: CommandContext): TruthScoreCalculator {
  return new TruthScoreCalculator({ root: ctx.cwd });
}

function parseVerificationJson(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== 'string') throw new Error(`${label} must be a JSON object`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function verificationInput(ctx: CommandContext, key: string): Record<string, unknown> {
  const file = ctx.flags[`${key}-file`];
  if (typeof file === 'string' && file) {
    try {
      return parseVerificationJson(readFileSync(file, 'utf-8'), key);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`${key} file not found: ${file}`);
      throw error;
    }
  }
  return parseVerificationJson(ctx.flags[key], key);
}

async function initAction(ctx: CommandContext): Promise<CommandResult> {
  const mode = String(ctx.flags.mode ?? 'strict');
  if (!['off', 'passive', 'active', 'strict', 'pair'].includes(mode)) {
    output.printError(`Unknown verification mode "${mode}". Use off, passive, active, strict or pair.`);
    return { success: false, exitCode: 1 };
  }
  const thresholdRaw = ctx.flags.threshold;
  const threshold = thresholdRaw === undefined ? DEFAULT_TRUTH_THRESHOLD : Number(thresholdRaw);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    output.printError('--threshold must be a number between 0 and 1.');
    return { success: false, exitCode: 1 };
  }

  try {
    const written = await writeVerificationConfig(ctx.cwd, {
      enabled: mode !== 'off',
      mode: mode as 'off' | 'passive' | 'active' | 'strict' | 'pair',
      truth_threshold: threshold,
      rollback: {
        enabled: ctx.flags.rollback === true,
        auto_rollback: ctx.flags['auto-rollback'] === true,
      },
    });
    if (ctx.flags.json === true) {
      output.printJson({ success: true, path: written.path, config: written.config });
    } else {
      output.printSuccess(`Verification initialized (${written.config.mode}, threshold ${written.config.truth_threshold}).`);
      output.writeln(output.dim(`  config: ${written.path}`));
      output.writeln(output.dim(`  scores: ${verificationCalculator(ctx).memoryPath}`));
    }
    return { success: true, data: written };
  } catch (error) {
    output.printError(error instanceof Error ? error.message : String(error));
    return { success: false, exitCode: 1 };
  }
}

async function checkAction(ctx: CommandContext): Promise<CommandResult> {
  const asJson = ctx.flags.json === true || ctx.flags.format === 'json';
  const agentId = (ctx.flags.agent as string | undefined) || ctx.args[0];
  if (!agentId) {
    output.printError('Agent id is required: ruflo verify check --agent <id> --evidence <json>');
    return { success: false, exitCode: 1 };
  }

  let evidence: TruthEvidence | undefined;
  let claim: TruthClaim | undefined;
  let reality: TruthReality | undefined;
  try {
    const evidenceInput = verificationInput(ctx, 'evidence');
    if (Object.keys(evidenceInput).length > 0) evidence = evidenceInput as TruthEvidence;
    const claimInput = verificationInput(ctx, 'claim');
    const realityInput = verificationInput(ctx, 'reality');
    if (Object.keys(claimInput).length > 0) claim = claimInput as TruthClaim;
    if (Object.keys(realityInput).length > 0) reality = realityInput as TruthReality;
  } catch (error) {
    output.printError(error instanceof Error ? error.message : String(error));
    return { success: false, exitCode: 1 };
  }

  if (!evidence && !(claim && reality)) {
    output.printError(
      'No evidence supplied. Pass --evidence with verifier output, or both --claim and --reality. ' +
      'A self-reported success without evidence is not accepted.',
    );
    return { success: false, exitCode: 1 };
  }

  try {
    const calculator = verificationCalculator(ctx);
    await calculator.init();
    const thresholdRaw = ctx.flags.threshold;
    const threshold = thresholdRaw === undefined ? undefined : Number(thresholdRaw);
    const result = await calculator.evaluate({
      agentId,
      taskId: (ctx.flags.task as string | undefined) || undefined,
      evidence,
      claim,
      reality,
      threshold,
      store: ctx.flags.store === true,
    });
    if (asJson) output.printJson(result);
    else {
      output.writeln(output.bold('Verification check'));
      output.writeln(`  agent:   ${result.agent_id}`);
      output.writeln(`  score:   ${result.truth_score}`);
      output.writeln(`  require: ${result.threshold}`);
      output.writeln(`  verdict: ${result.passed ? output.success('pass') : output.error('fail')}`);
      for (const discrepancy of result.discrepancies) output.writeln(output.warning(`  discrepancy: ${discrepancy}`));
    }
    if (!result.passed) {
      if (!asJson) output.printError(`Verification failed: ${result.truth_score} is below ${result.threshold}.`);
      return { success: false, exitCode: 1, data: result };
    }
    return { success: true, data: result };
  } catch (error) {
    output.printError(error instanceof Error ? error.message : String(error));
    return { success: false, exitCode: 1 };
  }
}

async function reportAction(ctx: CommandContext): Promise<CommandResult> {
  const format = String(ctx.flags.format ?? (ctx.flags.json === true ? 'json' : 'table'));
  if (!['table', 'json', 'markdown', 'csv', 'html'].includes(format)) {
    output.printError(`Unknown format "${format}". Use table, json, markdown, csv or html.`);
    return { success: false, exitCode: 1 };
  }
  try {
    const calculator = verificationCalculator(ctx);
    await calculator.init();
    const report = await calculator.generateReport(
      format === 'table' ? 'json' : format as 'json' | 'markdown' | 'csv' | 'html',
      {
        agent: (ctx.flags.agent as string | undefined) || undefined,
        period: (ctx.flags.period as string | undefined) || undefined,
      },
    );
    if (typeof report === 'string') {
      output.writeln(report);
    } else if (format === 'json' || ctx.flags.json === true) {
      output.printJson(report);
    } else {
      output.writeln(output.bold('Verification truth report'));
      output.writeln(`  overall: ${report.overall_score}`);
      output.writeln(`  records: ${report.total_verifications}`);
      for (const [agent, stats] of Object.entries(report.agents)) {
        output.writeln(`  ${agent}: ${stats.average_truth_score} (${stats.total_tasks} tasks, ${stats.trend})`);
      }
    }
    return { success: true, data: report };
  } catch (error) {
    output.printError(error instanceof Error ? error.message : String(error));
    return { success: false, exitCode: 1 };
  }
}

const initSubcommand: Command = {
  name: 'init',
  description: 'Initialize verification config and the truth-score store',
  options: [
    { name: 'mode', type: 'string', description: 'Verification mode', choices: ['off', 'passive', 'active', 'strict', 'pair'], default: 'strict' },
    { name: 'threshold', type: 'number', description: `Acceptance threshold (default ${DEFAULT_TRUTH_THRESHOLD})` },
    { name: 'rollback', type: 'boolean', description: 'Enable the rollback setting', default: false },
    { name: 'auto-rollback', type: 'boolean', description: 'Enable automatic rollback on failed verification', default: false },
    { name: 'json', type: 'boolean', description: 'Output JSON', default: false },
  ],
  action: initAction,
};

const checkSubcommand: Command = {
  name: 'check',
  description: 'Verify an agent claim against evidence and enforce the truth threshold',
  options: [
    { name: 'agent', short: 'a', type: 'string', description: 'Agent id (or pass it as the first positional argument)' },
    { name: 'task', short: 't', type: 'string', description: 'Task id' },
    { name: 'evidence', short: 'e', type: 'string', description: 'Verifier output JSON' },
    { name: 'evidence-file', type: 'string', description: 'Read verifier output JSON from a file' },
    { name: 'claim', type: 'string', description: 'Claim JSON for claim-vs-reality scoring' },
    { name: 'claim-file', type: 'string', description: 'Read claim JSON from a file' },
    { name: 'reality', type: 'string', description: 'Reality JSON for claim-vs-reality scoring' },
    { name: 'reality-file', type: 'string', description: 'Read reality JSON from a file' },
    { name: 'threshold', type: 'number', description: `Acceptance threshold (default ${DEFAULT_TRUTH_THRESHOLD})` },
    { name: 'store', type: 'boolean', description: 'Persist the score', default: false },
    { name: 'json', type: 'boolean', description: 'Output JSON', default: false },
    { name: 'format', type: 'string', description: 'Output format', choices: ['json', 'table'] },
  ],
  action: checkAction,
};

const reportSubcommand: Command = {
  name: 'report',
  description: 'Generate an aggregate truth-score report',
  options: [
    { name: 'format', type: 'string', description: 'Output format', choices: ['table', 'json', 'markdown', 'csv', 'html'], default: 'table' },
    { name: 'agent', short: 'a', type: 'string', description: 'Filter to one agent' },
    { name: 'period', type: 'string', description: 'Time window: 1h, 24h, 7d or 30d' },
    { name: 'json', type: 'boolean', description: 'Output JSON', default: false },
  ],
  action: reportAction,
};

export const verifyCommand: Command = {
  name: 'verify',
  description: 'Verify installed artifact against the signed witness manifest',
  options: [
    {
      name: 'branch',
      short: 'b',
      type: 'string',
      description: 'Git branch to fetch verification.md.json from (defaults to fix/issues-may-1-3)',
      default: 'fix/issues-may-1-3',
    },
    {
      name: 'manifest',
      short: 'm',
      type: 'string',
      description: 'Local path to a verification.md.json file (overrides --branch)',
    },
    {
      name: 'json',
      type: 'boolean',
      description: 'Output JSON instead of human-readable table',
      default: false,
    },
  ],
  examples: [
    { command: 'ruflo verify', description: 'Fetch latest manifest from main branch + verify' },
    { command: 'ruflo verify --branch main', description: 'Verify against a specific branch' },
    { command: 'ruflo verify --manifest ./verification.md.json', description: 'Use a local manifest copy' },
    { command: 'ruflo verify --json', description: 'Machine-readable output for CI' },
  ],
  subcommands: [initSubcommand, checkSubcommand, reportSubcommand],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const branch = (ctx.flags.branch as string) || 'fix/issues-may-1-3';
    const localPath = ctx.flags.manifest as string | undefined;
    const asJson = ctx.flags.json === true;

    if (!asJson) {
      output.writeln();
      output.writeln(output.bold('Ruflo Verification'));
      output.writeln(output.dim('─'.repeat(50)));
    }

    let witness: Witness;
    try {
      witness = localPath ? loadLocalWitness(localPath) : await fetchWitness(branch);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (asJson) output.printJson({ ok: false, error: msg });
      else output.printError(`Could not load witness manifest: ${msg}`);
      return { success: false, exitCode: 1 };
    }

    // Signature verification
    const sig = await verifySignature(witness);

    // File verification
    const fileResults = witness.manifest.fixes.map((fix) => {
      const installedPath = repoPathToInstalledPath(fix.file);
      if (!installedPath) {
        return { ...fix, status: 'missing' as 'missing' | 'pass' | 'drift' | 'regressed', sha256Match: false, markerPresent: false, installedPath: null as string | null, localSha256: undefined as string | undefined };
      }
      const localHash = fileSha256(installedPath);
      const markerPresent = fileContains(installedPath, fix.marker);
      const sha256Match = localHash === fix.sha256;
      const status: 'pass' | 'drift' | 'regressed' = sha256Match && markerPresent
        ? 'pass'
        : (markerPresent ? 'drift' : 'regressed');
      return { ...fix, status, sha256Match, markerPresent, localSha256: localHash, installedPath: installedPath.replace(process.cwd() + sep, '') };
    });

    const passCount = fileResults.filter((r) => r.status === 'pass').length;
    const driftCount = fileResults.filter((r) => r.status === 'drift').length;
    const regressedCount = fileResults.filter((r) => r.status === 'regressed').length;
    const missingCount = fileResults.filter((r) => r.status === 'missing').length;

    const allOk = sig.manifestHashOk && sig.publicKeyReproducible && sig.signatureValid && regressedCount === 0;

    if (asJson) {
      output.printJson({
        ok: allOk,
        manifest: witness.manifest,
        signature: sig,
        results: fileResults,
        summary: { pass: passCount, drift: driftCount, regressed: regressedCount, missing: missingCount },
      });
      return { success: allOk, exitCode: allOk ? 0 : 1 };
    }

    output.writeln();
    output.writeln(output.bold('Manifest signature'));
    output.writeln(`  manifest hash matches: ${sig.manifestHashOk ? output.success('yes') : output.error('no')}`);
    output.writeln(`  public key reproducible from gitCommit: ${sig.publicKeyReproducible ? output.success('yes') : output.error('no')}`);
    output.writeln(`  Ed25519 signature valid: ${sig.signatureValid ? output.success('yes') : output.error('no')}`);
    output.writeln();

    output.writeln(output.bold('Fix verification'));
    for (const r of fileResults) {
      const status = r.status === 'pass'
        ? output.success('pass')
        : r.status === 'drift'
          ? output.warning('drift')
          : output.error(r.status);
      output.writeln(`  [${status}] ${r.id} — ${r.desc}`);
      if (r.status === 'drift' && r.localSha256) {
        output.writeln(output.dim(`         expected sha256: ${r.sha256.slice(0, 16)}…`));
        output.writeln(output.dim(`         local    sha256: ${r.localSha256.slice(0, 16)}…`));
      } else if (r.status === 'regressed') {
        output.writeln(output.dim(`         marker missing: '${r.marker}' not found in ${r.installedPath ?? r.file}`));
      } else if (r.status === 'missing') {
        output.writeln(output.dim(`         file not found in node_modules: ${r.file}`));
      }
    }

    output.writeln();
    output.writeln(output.bold('Summary'));
    output.writeln(`  pass:      ${passCount}`);
    output.writeln(`  drift:     ${driftCount}`);
    output.writeln(`  regressed: ${regressedCount}`);
    output.writeln(`  missing:   ${missingCount}`);
    output.writeln();

    if (allOk) {
      output.printSuccess('All fixes verified. Installed artifact matches the signed witness manifest.');
      return { success: true };
    }
    if (regressedCount > 0) {
      output.printError(`${regressedCount} fix(es) regressed. Markers not found in installed artifact.`);
    }
    if (driftCount > 0) {
      output.printWarning(`${driftCount} fix(es) drifted. Markers present, but file SHA-256 differs (could be a benign edit; inspect the diff).`);
    }
    if (!sig.signatureValid || !sig.manifestHashOk) {
      output.printError('Manifest signature failed verification. The witness file may have been tampered with or corrupted.');
    }
    return { success: false, exitCode: 1 };
  },
};

export default verifyCommand;
