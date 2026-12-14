/**
 * `ruflo truth` — truth scoring and reliability reporting (#640).
 *
 * The command is the CLI surface over `verification/truth-scorer.ts`. It never
 * invents a score: `score` requires evidence or a claim/reality pair, and
 * `--enforce` exits non-zero when the evidence-backed score misses the
 * configured threshold. `report`, `history`, and `reliability` read only what
 * earlier evaluations persisted.
 */

import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { output } from '../output.js';
import {
  DEFAULT_TRUTH_THRESHOLD,
  TruthScoreCalculator,
  type TruthClaim,
  type TruthEvidence,
  type TruthReality,
  type TruthReport,
} from '../verification/truth-scorer.js';

function calculatorFor(ctx: CommandContext): TruthScoreCalculator {
  return new TruthScoreCalculator({ root: ctx.cwd });
}

function parseJsonObject(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== 'string') throw new Error(`${label} must be a JSON object`);
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${label} must be a JSON object`);
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readJsonFile(path: string, label: string): Promise<Record<string, unknown>> {
  try {
    return parseJsonObject(await fs.readFile(path, 'utf8'), label);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`${label} file not found: ${path}`);
    }
    throw error;
  }
}

function numberFlag(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`invalid number: ${String(value)}`);
  return parsed;
}

function agentFromContext(ctx: CommandContext): string | undefined {
  const agent = (ctx.flags.agent as string | undefined) || ctx.args[0];
  return agent && String(agent).trim() ? String(agent).trim() : undefined;
}

async function loadEvidence(ctx: CommandContext): Promise<Record<string, unknown>> {
  if (typeof ctx.flags['evidence-file'] === 'string' && ctx.flags['evidence-file']) {
    return readJsonFile(ctx.flags['evidence-file'], 'evidence');
  }
  return parseJsonObject(ctx.flags.evidence, 'evidence');
}

async function scoreAction(ctx: CommandContext): Promise<CommandResult> {
  const asJson = ctx.flags.json === true || ctx.flags.format === 'json';
  const agentId = agentFromContext(ctx);
  if (!agentId) {
    output.printError('Agent id is required: ruflo truth score --agent <id> --evidence \'{"test_results":...}\'');
    return { success: false, exitCode: 1 };
  }

  let evidence: TruthEvidence | undefined;
  let claim: TruthClaim | undefined;
  let reality: TruthReality | undefined;

  try {
    const evidenceInput = await loadEvidence(ctx);
    if (Object.keys(evidenceInput).length > 0) evidence = evidenceInput as TruthEvidence;

    const claimInput = await readJsonInput(ctx, 'claim');
    const realityInput = await readJsonInput(ctx, 'reality');
    if (Object.keys(claimInput).length > 0) claim = claimInput as TruthClaim;
    if (Object.keys(realityInput).length > 0) reality = realityInput as TruthReality;
  } catch (error) {
    output.printError(error instanceof Error ? error.message : String(error));
    return { success: false, exitCode: 1 };
  }

  if (!evidence && !(claim && reality)) {
    output.printError(
      'No evidence supplied. Pass --evidence (or --evidence-file) with verifier output, ' +
      'or both --claim and --reality. An unverified claim is not a success.',
    );
    return { success: false, exitCode: 1 };
  }

  const calculator = calculatorFor(ctx);
  try {
    await calculator.init();
    const threshold = numberFlag(ctx.flags.threshold);
    const result = await calculator.evaluate({
      agentId,
      taskId: (ctx.flags.task as string | undefined) || undefined,
      evidence,
      claim,
      reality,
      threshold,
      store: ctx.flags.store === true,
    });

    if (asJson) {
      output.printJson(result);
    } else {
      output.writeln(output.bold('Truth score'));
      output.writeln(`  agent:     ${result.agent_id}`);
      output.writeln(`  task:      ${result.task_id}`);
      output.writeln(`  score:     ${result.truth_score}`);
      output.writeln(`  threshold: ${result.threshold}`);
      output.writeln(`  verdict:   ${result.passed ? output.success('pass') : output.error('fail')}`);
      for (const discrepancy of result.discrepancies) output.writeln(output.warning(`  discrepancy: ${discrepancy}`));
      if (result.stored_path) output.writeln(output.dim(`  stored:    ${result.stored_path}`));
    }

    if (ctx.flags.enforce === true && !result.passed) {
      if (!asJson) {
        output.printError(
          `Claim rejected: truth score ${result.truth_score} is below the ${result.threshold} threshold.`,
        );
      }
      return { success: false, exitCode: 1, data: result };
    }
    return { success: true, data: result };
  } catch (error) {
    output.printError(error instanceof Error ? error.message : String(error));
    return { success: false, exitCode: 1 };
  }
}

async function readJsonInput(ctx: CommandContext, key: string): Promise<Record<string, unknown>> {
  const file = ctx.flags[`${key}-file`];
  if (typeof file === 'string' && file) return readJsonFile(file, key);
  return parseJsonObject(ctx.flags[key], key);
}

async function historyAction(ctx: CommandContext): Promise<CommandResult> {
  const agentId = agentFromContext(ctx);
  if (!agentId) {
    output.printError('Agent id is required: ruflo truth history --agent <id>');
    return { success: false, exitCode: 1 };
  }

  try {
    const calculator = calculatorFor(ctx);
    await calculator.init();
    const limit = numberFlag(ctx.flags.limit) ?? 10;
    const history = await calculator.getAgentHistory(agentId, limit);
    if (ctx.flags.json === true || ctx.flags.format === 'json') {
      output.printJson(history);
      return { success: true, data: history };
    }
    if (history.length === 0) {
      output.writeln(`No truth scores recorded for ${agentId}.`);
      return { success: true, data: history };
    }
    output.printTable({
      columns: [
        { key: 'timestamp', header: 'Timestamp', width: 24, format: (value) => new Date(Number(value)).toISOString() },
        { key: 'task_id', header: 'Task' },
        { key: 'truth_score', header: 'Score' },
        { key: 'threshold', header: 'Threshold' },
        { key: 'passed', header: 'Passed', format: (value) => value === true ? 'yes' : 'no' },
      ],
      data: history as unknown as Array<Record<string, unknown>>,
    });
    return { success: true, data: history };
  } catch (error) {
    output.printError(error instanceof Error ? error.message : String(error));
    return { success: false, exitCode: 1 };
  }
}

async function reliabilityAction(ctx: CommandContext): Promise<CommandResult> {
  const agentId = agentFromContext(ctx);
  if (!agentId) {
    output.printError('Agent id is required: ruflo truth reliability --agent <id>');
    return { success: false, exitCode: 1 };
  }

  try {
    const calculator = calculatorFor(ctx);
    await calculator.init();
    const reliability = await calculator.calculateAgentReliability(agentId);
    if (ctx.flags.json === true || ctx.flags.format === 'json') {
      output.printJson({ agent_id: agentId, ...reliability });
      return { success: true, data: reliability };
    }
    output.writeln(output.bold(`Reliability for ${agentId}`));
    output.writeln(`  reliability: ${reliability.reliability}`);
    output.writeln(`  pass rate:   ${Math.round(reliability.pass_rate * 100)}%`);
    output.writeln(`  samples:     ${reliability.sample_size}`);
    output.writeln(`  trend:       ${reliability.trend}`);
    return { success: true, data: reliability };
  } catch (error) {
    output.printError(error instanceof Error ? error.message : String(error));
    return { success: false, exitCode: 1 };
  }
}

function printReport(report: TruthReport): void {
  output.writeln(output.bold('Truth metrics'));
  output.writeln(`  overall score: ${report.overall_score}`);
  output.writeln(`  threshold:     ${report.threshold}`);
  output.writeln(`  evaluations:   ${report.total_verifications}`);
  output.writeln(`  median:        ${report.statistics.median}`);
  output.writeln(`  std deviation: ${report.statistics.standard_deviation}`);
  const agents = Object.entries(report.agents);
  if (agents.length === 0) {
    output.writeln(output.dim('  No truth scores recorded yet.'));
    return;
  }
  output.writeln();
  output.printTable({
    columns: [
      { key: 'agent', header: 'Agent' },
      { key: 'total_tasks', header: 'Tasks' },
      { key: 'average_truth_score', header: 'Avg Score' },
      { key: 'pass_rate', header: 'Pass Rate', format: (value) => `${Math.round(Number(value) * 100)}%` },
      { key: 'trend', header: 'Trend' },
    ],
    data: agents.map(([agent, stats]) => ({ agent, ...stats })),
  });
}

async function reportAction(ctx: CommandContext): Promise<CommandResult> {
  const format = String(ctx.flags.format ?? (ctx.flags.json === true ? 'json' : 'table'));
  if (!['table', 'json', 'markdown', 'csv', 'html'].includes(format)) {
    output.printError(`Unknown format "${format}". Use table, json, markdown, csv or html.`);
    return { success: false, exitCode: 1 };
  }

  try {
    const calculator = calculatorFor(ctx);
    await calculator.init();
    const threshold = numberFlag(ctx.flags.threshold);
    const report = await calculator.generateReport(
      format === 'table' ? 'json' : format as 'json' | 'markdown' | 'csv' | 'html',
      {
        agent: (ctx.flags.agent as string | undefined) || undefined,
        period: (ctx.flags.period as string | undefined) || undefined,
        threshold,
      },
    );

    const exportPath = ctx.flags.export as string | undefined;
    if (exportPath) {
      const body = typeof report === 'string'
        ? report
        : JSON.stringify(report, null, 2) + '\n';
      await fs.writeFile(resolve(ctx.cwd, exportPath), body, 'utf8');
      if (ctx.flags.json !== true && format === 'table') output.printSuccess(`Report written to ${exportPath}`);
    }

    if (typeof report === 'string') {
      if (format === 'markdown') output.writeln(report);
      else output.writeln(report);
      return { success: true, data: report };
    }

    if (format === 'json' || ctx.flags.json === true) {
      output.printJson(report);
    } else {
      printReport(report);
    }
    return { success: true, data: report };
  } catch (error) {
    output.printError(error instanceof Error ? error.message : String(error));
    return { success: false, exitCode: 1 };
  }
}

const scoreSub: Command = {
  name: 'score',
  description: 'Score an agent claim against verifier evidence',
  options: [
    { name: 'agent', short: 'a', type: 'string', description: 'Agent id (or pass it as the first positional argument)' },
    { name: 'task', short: 't', type: 'string', description: 'Task id (defaults to a timestamped id)' },
    { name: 'evidence', short: 'e', type: 'string', description: 'Verifier output JSON: test_results, lint_results, type_results, build_results' },
    { name: 'evidence-file', type: 'string', description: 'Read verifier output JSON from a file' },
    { name: 'claim', type: 'string', description: 'Claim JSON for claim-vs-reality scoring' },
    { name: 'claim-file', type: 'string', description: 'Read claim JSON from a file' },
    { name: 'reality', type: 'string', description: 'Reality JSON for claim-vs-reality scoring' },
    { name: 'reality-file', type: 'string', description: 'Read reality JSON from a file' },
    { name: 'threshold', type: 'number', description: `Acceptance threshold (default ${DEFAULT_TRUTH_THRESHOLD})` },
    { name: 'store', type: 'boolean', description: 'Persist the score under .claude-flow/memory/truth-scores', default: false },
    { name: 'enforce', type: 'boolean', description: 'Exit non-zero when the score misses the threshold', default: false },
    { name: 'json', type: 'boolean', description: 'Output JSON', default: false },
    { name: 'format', type: 'string', description: 'Output format (json for machine-readable output)', choices: ['json', 'table'] },
  ],
  examples: [
    { command: 'ruflo truth score --agent coder-1 --evidence \'{"test_results":{"passed":95,"total":100},"lint_results":{"errors":0},"type_results":{"errors":0},"build_results":{"success":true}}\' --enforce', description: 'Enforce a 0.95 claim' },
    { command: 'ruflo truth score --agent coder-1 --claim \'{"tests_pass":true}\' --reality \'{"tests_pass":false}\'', description: 'Score claim accuracy' },
  ],
  action: scoreAction,
};

const historySub: Command = {
  name: 'history',
  description: 'Show an agent\'s stored truth scores',
  options: [
    { name: 'agent', short: 'a', type: 'string', description: 'Agent id (or pass it as the first positional argument)' },
    { name: 'limit', short: 'l', type: 'number', description: 'Maximum records to return', default: 10 },
    { name: 'json', type: 'boolean', description: 'Output JSON', default: false },
    { name: 'format', type: 'string', description: 'Output format', choices: ['json', 'table'] },
  ],
  action: historyAction,
};

const reliabilitySub: Command = {
  name: 'reliability',
  description: 'Calculate an agent\'s historical reliability and trend',
  options: [
    { name: 'agent', short: 'a', type: 'string', description: 'Agent id (or pass it as the first positional argument)' },
    { name: 'json', type: 'boolean', description: 'Output JSON', default: false },
    { name: 'format', type: 'string', description: 'Output format', choices: ['json', 'table'] },
  ],
  action: reliabilityAction,
};

const reportSub: Command = {
  name: 'report',
  description: 'Generate an aggregate truth-score report',
  options: [
    { name: 'format', type: 'string', description: 'Output format', choices: ['table', 'json', 'markdown', 'csv', 'html'], default: 'table' },
    { name: 'agent', short: 'a', type: 'string', description: 'Filter to one agent' },
    { name: 'period', type: 'string', description: 'Time window: 1h, 24h, 7d or 30d' },
    { name: 'threshold', type: 'number', description: 'Only show agents below this average score' },
    { name: 'export', type: 'string', description: 'Write the report to a file' },
    { name: 'json', type: 'boolean', description: 'Output JSON', default: false },
  ],
  examples: [
    { command: 'ruflo truth report --format json', description: 'Machine-readable report for CI' },
    { command: 'ruflo truth report --period 7d --export truth.html --format html', description: 'Export a weekly HTML report' },
  ],
  action: reportAction,
};

export const truthCommand: Command = {
  name: 'truth',
  description: 'Truth scoring, enforcement and agent reliability metrics',
  options: [
    { name: 'format', type: 'string', description: 'Output format', choices: ['table', 'json', 'markdown', 'csv', 'html'], default: 'table' },
    { name: 'agent', short: 'a', type: 'string', description: 'Filter to one agent' },
    { name: 'period', type: 'string', description: 'Time window: 1h, 24h, 7d or 30d' },
    { name: 'threshold', type: 'number', description: 'Only show agents below this average score' },
    { name: 'export', type: 'string', description: 'Write the report to a file' },
    { name: 'json', type: 'boolean', description: 'Output JSON', default: false },
  ],
  subcommands: [scoreSub, historySub, reliabilitySub, reportSub],
  examples: [
    { command: 'ruflo truth', description: 'Show the aggregate truth-score report' },
    { command: 'ruflo truth score --agent coder-1 --evidence-file evidence.json --enforce', description: 'Reject a claim that evidence does not support' },
    { command: 'ruflo truth reliability --agent coder-1', description: 'Show one agent\'s historical reliability' },
  ],
  action: reportAction,
};

export default truthCommand;