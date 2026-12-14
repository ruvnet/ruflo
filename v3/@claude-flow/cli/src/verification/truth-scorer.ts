/**
 * Truth scoring for agent claims (#640).
 *
 * The scoring model answers one question: when an agent says a task is done,
 * what evidence says it is actually done? Evidence is deliberately limited to
 * observable verifier output — test counts, lint/type errors, and build status.
 * A claim with no evidence scores 0; nothing here guesses or fabricates a
 * signal.
 *
 * Weights and the acceptance threshold are configurable through
 * `.claude/config/verification.json`. The defaults follow the issue's proposed
 * mechanics: tests dominate, and the minimum acceptance threshold is 0.95.
 *
 * Scores are append-only records under `.claude-flow/memory/truth-scores/`,
 * one JSON file per evaluation, so an agent's reliability can be audited and
 * trended without mutating history.
 */

import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';

export const DEFAULT_TRUTH_THRESHOLD = 0.95;

/** Evidence weights. They sum to 1 so a fully green run scores exactly 1.0. */
export interface TruthWeights {
  tests: number;
  lint: number;
  types: number;
  build: number;
}

export const DEFAULT_TRUTH_WEIGHTS: Readonly<TruthWeights> = Object.freeze({
  tests: 0.4,
  lint: 0.2,
  types: 0.2,
  build: 0.2,
});

export type VerificationMode = 'off' | 'passive' | 'active' | 'strict' | 'pair';

export interface VerificationConfig {
  enabled: boolean;
  mode: VerificationMode;
  truth_threshold: number;
  weights: TruthWeights;
  rollback: { enabled: boolean; auto_rollback: boolean };
  test_requirements: { unit: boolean; integration: boolean; e2e: boolean };
}

export const DEFAULT_VERIFICATION_CONFIG: Readonly<VerificationConfig> = Object.freeze({
  enabled: false,
  mode: 'passive',
  truth_threshold: DEFAULT_TRUTH_THRESHOLD,
  weights: { ...DEFAULT_TRUTH_WEIGHTS },
  rollback: { enabled: false, auto_rollback: false },
  test_requirements: { unit: true, integration: true, e2e: false },
});

/** Observable verifier output supplied by the agent or the harness. */
export interface TruthEvidence {
  test_results?: { passed: number; total: number };
  lint_results?: { errors: number };
  type_results?: { errors: number };
  build_results?: { success: boolean };
}

/** What the agent says it achieved. */
export interface TruthClaim {
  tests_pass?: boolean;
  no_lint_errors?: boolean;
  no_type_errors?: boolean;
  builds_successfully?: boolean;
}

/** What actually happened. */
export interface TruthReality {
  tests_pass?: boolean;
  lint_errors?: number;
  type_errors?: number;
  build_success?: boolean;
}

export interface TruthComparison {
  claim: TruthClaim;
  reality: TruthReality;
  discrepancies: string[];
  truth_score: number;
}

export interface TruthScoreRecord {
  agent_id: string;
  task_id: string;
  truth_score: number;
  timestamp: number;
  evidence: TruthEvidence;
  threshold: number;
  passed: boolean;
  discrepancies?: string[];
  metadata?: Record<string, unknown>;
}

export interface AgentReliability {
  reliability: number;
  pass_rate: number;
  sample_size: number;
  trend: TruthTrend;
}

export type TruthTrend = 'improving' | 'declining' | 'stable' | 'insufficient_data';

export interface AgentReport {
  total_tasks: number;
  average_truth_score: number;
  pass_rate: number;
  trend: TruthTrend;
  min_truth_score?: number;
  max_truth_score?: number;
}

export interface TruthReport {
  generated_at: string;
  total_verifications: number;
  threshold: number;
  overall_score: number;
  statistics: {
    mean: number;
    median: number;
    standard_deviation: number;
  };
  agents: Record<string, AgentReport>;
}

export interface TruthScorerOptions {
  /** Project root. Defaults to the current working directory. */
  root?: string;
  /** Override `.claude/config/verification.json`. */
  configPath?: string;
  /** Override `.claude-flow/memory/truth-scores`. */
  memoryPath?: string;
  /** In-memory config; still merged with defaults. */
  config?: Partial<VerificationConfig>;
}

export interface EvidenceQuery {
  agentId: string;
  taskId?: string;
  evidence?: TruthEvidence;
  claim?: TruthClaim;
  reality?: TruthReality;
  threshold?: number;
  store?: boolean;
  metadata?: Record<string, unknown>;
}

export interface TruthEvaluation {
  agent_id: string;
  task_id: string;
  truth_score: number;
  threshold: number;
  passed: boolean;
  evidence: TruthEvidence;
  discrepancies: string[];
  comparison?: TruthComparison;
  stored_path?: string;
}

const safeNumber = (value: unknown, fallback = 0): number => {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.max(0, n);
};

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** A filesystem-safe identifier segment. Never lets `../` escape the store. */
export function safeSegment(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const cleaned = text.replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^\.+$/, '_');
  return cleaned || 'unknown';
}

function coerceThreshold(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function coerceWeights(raw: unknown): TruthWeights {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const weights: TruthWeights = {
    tests: coerceThreshold(source.tests, DEFAULT_TRUTH_WEIGHTS.tests),
    lint: coerceThreshold(source.lint, DEFAULT_TRUTH_WEIGHTS.lint),
    types: coerceThreshold(source.types, DEFAULT_TRUTH_WEIGHTS.types),
    build: coerceThreshold(source.build, DEFAULT_TRUTH_WEIGHTS.build),
  };
  // A malformed weights object should not silently make a green run < 1.0.
  const total = weights.tests + weights.lint + weights.types + weights.build;
  if (total <= 0) return { ...DEFAULT_TRUTH_WEIGHTS };
  return weights;
}

const MODES: readonly VerificationMode[] = ['off', 'passive', 'active', 'strict', 'pair'];

export function normalizeVerificationConfig(raw: unknown): VerificationConfig {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const mode = MODES.includes(source.mode as VerificationMode)
    ? (source.mode as VerificationMode)
    : DEFAULT_VERIFICATION_CONFIG.mode;
  const rollback = source.rollback && typeof source.rollback === 'object'
    ? (source.rollback as Record<string, unknown>)
    : {};
  const requirements = source.test_requirements && typeof source.test_requirements === 'object'
    ? (source.test_requirements as Record<string, unknown>)
    : {};
  return {
    enabled: source.enabled === true,
    mode,
    truth_threshold: coerceThreshold(source.truth_threshold, DEFAULT_TRUTH_THRESHOLD),
    weights: coerceWeights(source.weights),
    rollback: {
      enabled: rollback.enabled === true,
      auto_rollback: rollback.auto_rollback === true,
    },
    test_requirements: {
      unit: requirements.unit !== false,
      integration: requirements.integration !== false,
      e2e: requirements.e2e === true,
    },
  };
}

export function configPathFor(root: string): string {
  return join(root, '.claude', 'config', 'verification.json');
}

export function memoryPathFor(root: string): string {
  return join(root, '.claude-flow', 'memory', 'truth-scores');
}

/** Read `.claude/config/verification.json`; a missing or malformed file means defaults. */
export async function readVerificationConfig(root: string, path = configPathFor(root)): Promise<VerificationConfig> {
  try {
    return normalizeVerificationConfig(JSON.parse(await fs.readFile(path, 'utf8')));
  } catch {
    return { ...DEFAULT_VERIFICATION_CONFIG, weights: { ...DEFAULT_TRUTH_WEIGHTS } };
  }
}

/** Write the verification config (merging with the current one) and create the score store. */
export async function writeVerificationConfig(
  root: string,
  patch: Partial<VerificationConfig> = {},
): Promise<{ path: string; config: VerificationConfig }> {
  const path = configPathFor(root);
  const current = await readVerificationConfig(root, path);
  const config = normalizeVerificationConfig({ ...current, ...patch });
  await fs.mkdir(resolve(path, '..'), { recursive: true });
  await fs.writeFile(path, JSON.stringify(config, null, 2) + '\n', 'utf8');
  await fs.mkdir(memoryPathFor(root), { recursive: true });
  return { path, config };
}

/**
 * Calculate the evidence-backed truth score. Missing evidence contributes 0,
 * because an unverified claim is not evidence of success.
 */
export function calculateTruthScore(evidence: TruthEvidence, weights: TruthWeights = DEFAULT_TRUTH_WEIGHTS): number {
  let score = 0;

  if (evidence.test_results) {
    const passed = safeNumber(evidence.test_results.passed);
    const total = safeNumber(evidence.test_results.total);
    score += (passed / (total || 1)) * weights.tests;
  }
  if (evidence.lint_results !== undefined) {
    score += (safeNumber(evidence.lint_results.errors) === 0 ? 1 : 0) * weights.lint;
  }
  if (evidence.type_results !== undefined) {
    score += (safeNumber(evidence.type_results.errors) === 0 ? 1 : 0) * weights.types;
  }
  if (evidence.build_results !== undefined) {
    score += (evidence.build_results.success === true ? 1 : 0) * weights.build;
  }

  return round2(Math.min(1, score));
}

/** Compare each claim with the corresponding observed reality. */
export function compareClaimToReality(claim: TruthClaim, reality: TruthReality): TruthComparison {
  const discrepancies: string[] = [];

  if (claim.tests_pass === true && reality.tests_pass === false) {
    discrepancies.push('Claimed tests pass but they fail');
  }
  if (claim.no_lint_errors === true && safeNumber(reality.lint_errors) > 0) {
    discrepancies.push(`Claimed no lint errors but found ${safeNumber(reality.lint_errors)}`);
  }
  if (claim.no_type_errors === true && safeNumber(reality.type_errors) > 0) {
    discrepancies.push(`Claimed no type errors but found ${safeNumber(reality.type_errors)}`);
  }
  if (claim.builds_successfully === true && reality.build_success === false) {
    discrepancies.push('Claimed successful build but build fails');
  }

  const totalClaims = Object.keys(claim).length;
  const accurateClaims = Math.max(0, totalClaims - discrepancies.length);
  return {
    claim,
    reality,
    discrepancies,
    truth_score: totalClaims === 0 ? 0 : accurateClaims / totalClaims,
  };
}

export class TruthScoreCalculator {
  readonly root: string;
  readonly configPath: string;
  readonly memoryPath: string;
  config: VerificationConfig;

  constructor(options: TruthScorerOptions = {}) {
    this.root = resolve(options.root ?? process.cwd());
    this.configPath = options.configPath ?? configPathFor(this.root);
    this.memoryPath = options.memoryPath ?? memoryPathFor(this.root);
    this.config = normalizeVerificationConfig({
      ...DEFAULT_VERIFICATION_CONFIG,
      ...options.config,
    });
  }

  /** Load the on-disk config. Safe to call more than once. */
  async init(): Promise<this> {
    this.config = await readVerificationConfig(this.root, this.configPath);
    return this;
  }

  /** The configured acceptance threshold. */
  get threshold(): number {
    return this.config.truth_threshold;
  }

  calculateScore(evidence: TruthEvidence): number {
    return calculateTruthScore(evidence, this.config.weights);
  }

  compareClaimToReality(claim: TruthClaim, reality: TruthReality): TruthComparison {
    return compareClaimToReality(claim, reality);
  }

  validateScore(score: number, threshold = this.threshold): boolean {
    return score >= threshold;
  }

  /**
   * Score an agent claim and optionally persist it.
   *
   * `evidence` and `claim`/`reality` are alternatives: the former measures
   * actual verifier output, the latter measures claim accuracy. Supplying both
   * uses the evidence score and reports the claim discrepancies alongside it.
   */
  async evaluate(query: EvidenceQuery): Promise<TruthEvaluation> {
    const agentId = safeSegment(query.agentId);
    const taskId = safeSegment(query.taskId ?? `task_${Date.now()}`);
    const threshold = coerceThreshold(query.threshold, this.threshold);

    const comparison = query.claim && query.reality
      ? compareClaimToReality(query.claim, query.reality)
      : undefined;

    if (!query.evidence && !comparison) {
      throw new Error('truth score requires evidence, or both claim and reality');
    }

    const evidence = query.evidence ?? {};
    const score = query.evidence
      ? this.calculateScore(evidence)
      : round2(comparison!.truth_score);
    const passed = score >= threshold;

    let storedPath: string | undefined;
    if (query.store) {
      storedPath = await this.storeTruthScore(agentId, taskId, score, evidence, threshold, {
        ...query.metadata,
        ...(comparison ? { discrepancies: comparison.discrepancies } : {}),
      });
    }

    return {
      agent_id: agentId,
      task_id: taskId,
      truth_score: score,
      threshold,
      passed,
      evidence,
      discrepancies: comparison?.discrepancies ?? [],
      ...(comparison ? { comparison } : {}),
      ...(storedPath ? { stored_path: storedPath } : {}),
    };
  }

  /** Persist one score record. Returns the file path written. */
  async storeTruthScore(
    agentId: string,
    taskId: string,
    score: number,
    evidence: TruthEvidence = {},
    threshold = this.threshold,
    metadata: Record<string, unknown> = {},
  ): Promise<string> {
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
      throw new Error('truth score must be a finite number between 0 and 1');
    }

    const agent = safeSegment(agentId);
    const task = safeSegment(taskId);
    const timestamp = Date.now();
    const record: TruthScoreRecord = {
      agent_id: agent,
      task_id: task,
      truth_score: round2(score),
      timestamp,
      evidence,
      threshold: coerceThreshold(threshold, this.threshold),
      passed: score >= coerceThreshold(threshold, this.threshold),
      ...(Array.isArray(metadata.discrepancies) ? { discrepancies: metadata.discrepancies as string[] } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    };

    await fs.mkdir(this.memoryPath, { recursive: true });
    const path = join(this.memoryPath, `${agent}_${task}_${timestamp}.json`);
    await fs.writeFile(path, JSON.stringify(record, null, 2), 'utf8');
    return path;
  }

  /** Historical records for an agent, newest first. */
  async getAgentHistory(agentId: string, limit = 10): Promise<TruthScoreRecord[]> {
    const agent = safeSegment(agentId);
    let files: string[];
    try {
      files = await fs.readdir(this.memoryPath);
    } catch {
      return [];
    }

    const records: TruthScoreRecord[] = [];
    for (const file of files) {
      if (!file.startsWith(`${agent}_`) || !file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(await fs.readFile(join(this.memoryPath, file), 'utf8')) as TruthScoreRecord;
        if (parsed && parsed.agent_id === agent && typeof parsed.truth_score === 'number') records.push(parsed);
      } catch {
        // A corrupt record must not hide the rest of the history.
      }
    }

    records.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
    return limit > 0 ? records.slice(0, limit) : records;
  }

  /** Historical reliability for one agent. A new agent starts neutral-positive. */
  async calculateAgentReliability(agentId: string): Promise<AgentReliability> {
    const history = await this.getAgentHistory(agentId, 100);
    if (history.length === 0) {
      return { reliability: 1, pass_rate: 1, sample_size: 0, trend: 'insufficient_data' };
    }

    const avgScore = history.reduce((sum, h) => sum + safeNumber(h.truth_score), 0) / history.length;
    const passRate = history.filter(h => h.passed === true).length / history.length;

    return {
      reliability: round2(avgScore),
      pass_rate: round2(passRate),
      sample_size: history.length,
      trend: this.calculateTrend(history),
    };
  }

  /**
   * Trend over newest-first history: compare the newest five records with the
   * five before them. Fewer than six records is not enough to call a trend.
   */
  calculateTrend(history: Array<{ truth_score: number }>): TruthTrend {
    if (history.length < 2) return 'insufficient_data';
    const recent = history.slice(0, 5);
    const older = history.slice(5, 10);
    if (older.length === 0) return 'insufficient_data';

    const average = (rows: Array<{ truth_score: number }>): number =>
      rows.reduce((sum, h) => sum + safeNumber(h.truth_score), 0) / rows.length;
    const recentAvg = average(recent);
    const olderAvg = average(older);

    if (recentAvg > olderAvg + 0.05) return 'improving';
    if (recentAvg < olderAvg - 0.05) return 'declining';
    return 'stable';
  }

  /**
   * Aggregate every stored record into a report. `format` may be json (an
   * object), markdown, csv, or html (strings).
   */
  async generateReport(
    format: 'json' | 'markdown' | 'markdown-table' | 'csv' | 'html' = 'json',
    options: { agent?: string; period?: string; threshold?: number } = {},
  ): Promise<TruthReport | string> {
    let files: string[] = [];
    try {
      files = (await fs.readdir(this.memoryPath)).filter(file => file.endsWith('.json'));
    } catch {
      // No store yet: report an empty, truthful result.
    }

    const cutoff = parsePeriod(options.period);
    const records: TruthScoreRecord[] = [];
    for (const file of files) {
      try {
        const record = JSON.parse(await fs.readFile(join(this.memoryPath, file), 'utf8')) as TruthScoreRecord;
        if (!record || typeof record.agent_id !== 'string' || typeof record.truth_score !== 'number') continue;
        if (cutoff !== null && safeNumber(record.timestamp) < cutoff) continue;
        if (options.agent && record.agent_id !== safeSegment(options.agent)) continue;
        records.push(record);
      } catch {
        // Skip corrupt records rather than failing the whole report.
      }
    }

    const byAgent = new Map<string, TruthScoreRecord[]>();
    for (const record of records) {
      const rows = byAgent.get(record.agent_id) ?? [];
      rows.push(record);
      byAgent.set(record.agent_id, rows);
    }

    const agents: Record<string, AgentReport> = {};
    for (const [agentId, rows] of byAgent) {
      const scores = rows.map(r => safeNumber(r.truth_score));
      const average = scores.reduce((sum, score) => sum + score, 0) / scores.length;
      const passRate = rows.filter(r => r.passed === true).length / rows.length;
      const averageScore = round2(average);
      if (options.threshold !== undefined && averageScore >= coerceThreshold(options.threshold, this.threshold)) {
        continue;
      }
      agents[agentId] = {
        total_tasks: rows.length,
        average_truth_score: averageScore,
        pass_rate: round2(passRate),
        trend: this.calculateTrend(rows),
        min_truth_score: round2(Math.min(...scores)),
        max_truth_score: round2(Math.max(...scores)),
      };
    }

    const allScores = records.map(r => safeNumber(r.truth_score));
    const overall = allScores.length > 0
      ? round2(allScores.reduce((sum, score) => sum + score, 0) / allScores.length)
      : 0;

    const report: TruthReport = {
      generated_at: new Date().toISOString(),
      total_verifications: records.length,
      threshold: this.threshold,
      overall_score: overall,
      statistics: {
        mean: overall,
        median: median(allScores),
        standard_deviation: standardDeviation(allScores),
      },
      agents,
    };

    switch (format) {
      case 'markdown':
        return this.formatReportAsMarkdown(report);
      case 'markdown-table':
        return this.formatReportAsMarkdownTable(report);
      case 'csv':
        return this.formatReportAsCsv(report);
      case 'html':
        return this.formatReportAsHtml(report);
      default:
        return report;
    }
  }

  formatReportAsMarkdown(report: TruthReport): string {
    let md = '# Truth Score Report\n\n';
    md += `Generated: ${report.generated_at}\n`;
    md += `Total Verifications: ${report.total_verifications}\n`;
    md += `Overall Truth Score: ${report.overall_score}\n`;
    md += `Threshold: ${report.threshold}\n\n`;
    md += '## Agent Performance\n\n';
    md += '| Agent | Tasks | Avg Truth Score | Pass Rate | Trend |\n';
    md += '|-------|-------|-----------------|-----------|-------|\n';

    for (const [agentId, stats] of Object.entries(report.agents)) {
      const trend = stats.trend === 'improving' ? '📈'
        : stats.trend === 'declining' ? '📉'
          : stats.trend === 'stable' ? '➡️' : '❔';
      md += `| ${agentId} | ${stats.total_tasks} | ${stats.average_truth_score} | ${stats.pass_rate * 100}% | ${trend} |\n`;
    }
    return md;
  }

  formatReportAsMarkdownTable(report: TruthReport): string {
    const rows = Object.entries(report.agents).map(([agentId, stats]) => ({
      Agent: agentId,
      Tasks: stats.total_tasks,
      Score: stats.average_truth_score,
      'Pass Rate': `${Math.round(stats.pass_rate * 100)}%`,
      Trend: stats.trend,
    }));
    if (rows.length === 0) return 'No truth scores recorded yet.';
    const headers = Object.keys(rows[0]!);
    return [
      `| ${headers.join(' | ')} |`,
      `| ${headers.map(() => '---').join(' | ')} |`,
      ...rows.map(row => `| ${headers.map(h => String((row as Record<string, unknown>)[h])).join(' | ')} |`),
    ].join('\n');
  }

  formatReportAsCsv(report: TruthReport): string {
    const lines = ['agent,total_tasks,average_truth_score,pass_rate,trend'];
    for (const [agentId, stats] of Object.entries(report.agents)) {
      lines.push([agentId, stats.total_tasks, stats.average_truth_score, stats.pass_rate, stats.trend].join(','));
    }
    return lines.join('\n');
  }

  formatReportAsHtml(report: TruthReport): string {
    const rows = Object.entries(report.agents)
      .map(([agentId, stats]) => `      <tr><td>${escapeHtml(agentId)}</td><td>${stats.total_tasks}</td><td>${stats.average_truth_score}</td><td>${Math.round(stats.pass_rate * 100)}%</td><td>${stats.trend}</td></tr>`)
      .join('\n');
    return [
      '<!doctype html>',
      '<html lang="en">',
      '<head><meta charset="utf-8"><title>Truth Score Report</title></head>',
      '<body>',
      '  <h1>Truth Score Report</h1>',
      `  <p>Generated: ${escapeHtml(report.generated_at)}</p>`,
      `  <p>Overall score: ${report.overall_score} (threshold ${report.threshold})</p>`,
      '  <table border="1" cellpadding="4" cellspacing="0">',
      '    <thead><tr><th>Agent</th><th>Tasks</th><th>Avg Truth Score</th><th>Pass Rate</th><th>Trend</th></tr></thead>',
      '    <tbody>',
      rows,
      '    </tbody>',
      '  </table>',
      '</body>',
      '</html>',
    ].join('\n');
  }
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!;
  return round2(value);
}

function standardDeviation(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return round2(Math.sqrt(variance));
}

/** `1h`, `24h`, `7d`, `30d` → epoch-ms cutoff, or null for "all time". */
export function parsePeriod(period: unknown): number | null {
  if (typeof period !== 'string' || !period.trim()) return null;
  const match = /^(\d+)\s*(m|h|d)$/i.exec(period.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const ms = unit === 'm' ? amount * 60_000 : unit === 'h' ? amount * 3_600_000 : amount * 86_400_000;
  return Date.now() - ms;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]!);
}

export { TruthScoreCalculator as TruthScorer };

export default TruthScoreCalculator;