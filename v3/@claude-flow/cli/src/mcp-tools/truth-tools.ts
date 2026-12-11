/**
 * Truth verification MCP tools (#640).
 *
 * These tools are the machine-callable surface of the truth-scoring system.
 * `verification_init` records the project's policy; `truth_score` evaluates a
 * claim against observable evidence and can enforce the threshold; and
 * `truth_report` reads the persisted scores. None of them infer success from a
 * self-report: no evidence means no passing score.
 */

import { type MCPTool, getProjectCwd } from './types.js';
import {
  DEFAULT_TRUTH_THRESHOLD,
  TruthScoreCalculator,
  writeVerificationConfig,
  type TruthClaim,
  type TruthEvidence,
  type TruthReality,
} from '../verification/truth-scorer.js';

const MODES = ['off', 'passive', 'active', 'strict', 'pair'] as const;

function objectInput(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== 'string') throw new Error(`${label} must be a JSON object`);
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required`);
  return value.trim();
}

export const truthTools: MCPTool[] = [
  {
    name: 'verification_init',
    description: 'Initialize the project verification policy and truth-score store. Use when native configuration files are wrong because verification needs a single, auditable policy (mode, acceptance threshold, rollback and test requirements) that every agent and CLI invocation reads; writing ad-hoc config per agent forks that policy. Pair with truth_score so the threshold you set here is the one enforcement applies.',
    category: 'verification',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: [...MODES], description: 'Verification mode (default strict)' },
        truth_threshold: { type: 'number', minimum: 0, maximum: 1, description: `Acceptance threshold (default ${DEFAULT_TRUTH_THRESHOLD})` },
        rollback_enabled: { type: 'boolean', description: 'Record that rollback is permitted' },
        auto_rollback: { type: 'boolean', description: 'Record that failed verification should roll back automatically' },
        test_requirements: {
          type: 'object',
          description: 'Required test classes: unit, integration, e2e',
          properties: {
            unit: { type: 'boolean' },
            integration: { type: 'boolean' },
            e2e: { type: 'boolean' },
          },
        },
      },
    },
    handler: async (input: Record<string, unknown>) => {
      try {
        const mode = input.mode === undefined ? 'strict' : String(input.mode);
        if (!MODES.includes(mode as typeof MODES[number])) {
          return { success: false, error: `mode must be one of: ${MODES.join(', ')}` };
        }
        const threshold = input.truth_threshold === undefined ? DEFAULT_TRUTH_THRESHOLD : Number(input.truth_threshold);
        if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
          return { success: false, error: 'truth_threshold must be between 0 and 1' };
        }
        const requirements = input.test_requirements && typeof input.test_requirements === 'object'
          ? input.test_requirements as Record<string, unknown>
          : {};
        const written = await writeVerificationConfig(getProjectCwd(), {
          enabled: mode !== 'off',
          mode: mode as typeof MODES[number],
          truth_threshold: threshold,
          rollback: {
            enabled: input.rollback_enabled === true,
            auto_rollback: input.auto_rollback === true,
          },
          test_requirements: {
            unit: requirements.unit !== false,
            integration: requirements.integration !== false,
            e2e: requirements.e2e === true,
          },
        });
        return { success: true, path: written.path, config: written.config };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  },
  {
    name: 'truth_score',
    description: 'Calculate or enforce an agent claim against verifier evidence. Use when a self-reported success is wrong because an agent can claim tests pass while they fail; this tool scores observable test/lint/type/build output and rejects a score below the configured threshold. Pair with verification_init for the policy and truth_report for the audit trail.',
    category: 'verification',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Agent making the claim' },
        task_id: { type: 'string', description: 'Task identifier' },
        claim: { type: 'object', description: 'Claim JSON (tests_pass, no_lint_errors, no_type_errors, builds_successfully)' },
        reality: { type: 'object', description: 'Reality JSON (tests_pass, lint_errors, type_errors, build_success)' },
        evidence: {
          type: 'object',
          description: 'Verifier output: test_results {passed,total}, lint_results {errors}, type_results {errors}, build_results {success}',
        },
        threshold: { type: 'number', minimum: 0, maximum: 1, description: 'Override the acceptance threshold' },
        action: { type: 'string', enum: ['calculate', 'enforce'], description: 'calculate (default) reports the score; enforce rejects below-threshold claims' },
        store: { type: 'boolean', description: 'Persist the score for reporting and reliability' },
        metadata: { type: 'object', description: 'Optional metadata stored with the score' },
      },
      required: ['agent_id'],
    },
    handler: async (input: Record<string, unknown>) => {
      try {
        const agentId = requiredText(input.agent_id, 'agent_id');
        const action = input.action === 'enforce' ? 'enforce' : 'calculate';
        const evidenceInput = objectInput(input.evidence, 'evidence');
        const claimInput = objectInput(input.claim, 'claim');
        const realityInput = objectInput(input.reality, 'reality');
        const evidence = Object.keys(evidenceInput).length > 0 ? evidenceInput as TruthEvidence : undefined;
        const claim = Object.keys(claimInput).length > 0 ? claimInput as TruthClaim : undefined;
        const reality = Object.keys(realityInput).length > 0 ? realityInput as TruthReality : undefined;
        if (!evidence && !(claim && reality)) {
          return {
            success: false,
            error: 'evidence (or both claim and reality) is required; an unverified claim cannot pass',
          };
        }

        const calculator = new TruthScoreCalculator({ root: getProjectCwd() });
        await calculator.init();
        const threshold = input.threshold === undefined ? undefined : Number(input.threshold);
        if (threshold !== undefined && (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)) {
          return { success: false, error: 'threshold must be between 0 and 1' };
        }
        const result = await calculator.evaluate({
          agentId,
          taskId: typeof input.task_id === 'string' ? input.task_id : undefined,
          evidence,
          claim,
          reality,
          threshold,
          store: input.store === true,
          metadata: objectInput(input.metadata, 'metadata'),
        });

        if (action === 'enforce' && !result.passed) {
          return {
            ...result,
            success: false,
            accepted: false,
            error: `claim rejected: truth score ${result.truth_score} is below ${result.threshold}`,
          };
        }
        return { ...result, success: true, accepted: result.passed };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  },
  {
    name: 'truth_report',
    description: 'Read the persisted truth-score report and per-agent reliability. Use when you need an audit trail across tasks and agents, not one claim; this tool aggregates stored records only, so it is wrong to use it in place of scoring fresh evidence. Pair with truth_score (store:true) so the report has records to aggregate.',
    category: 'verification',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Filter to one agent' },
        period: { type: 'string', description: 'Time window: 1h, 24h, 7d or 30d' },
        threshold: { type: 'number', minimum: 0, maximum: 1, description: 'Only include agents below this average score' },
        format: { type: 'string', enum: ['json', 'markdown', 'csv', 'html'], description: 'Output format (default json)' },
      },
    },
    handler: async (input: Record<string, unknown>) => {
      try {
        const calculator = new TruthScoreCalculator({ root: getProjectCwd() });
        await calculator.init();
        const format = typeof input.format === 'string' ? input.format : 'json';
        if (!['json', 'markdown', 'csv', 'html'].includes(format)) {
          return { success: false, error: 'format must be json, markdown, csv or html' };
        }
        const report = await calculator.generateReport(
          format as 'json' | 'markdown' | 'csv' | 'html',
          {
            agent: typeof input.agent_id === 'string' ? input.agent_id : undefined,
            period: typeof input.period === 'string' ? input.period : undefined,
            threshold: input.threshold === undefined ? undefined : Number(input.threshold),
          },
        );
        return { success: true, format, report };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  },
];

export default truthTools;