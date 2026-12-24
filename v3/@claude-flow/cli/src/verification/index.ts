/**
 * Verification subsystem (#640): truth scoring, policy config and reporting.
 */

export {
  DEFAULT_TRUTH_THRESHOLD,
  DEFAULT_TRUTH_WEIGHTS,
  DEFAULT_VERIFICATION_CONFIG,
  TruthScoreCalculator,
  TruthScorer,
  calculateTruthScore,
  compareClaimToReality,
  configPathFor,
  memoryPathFor,
  normalizeVerificationConfig,
  parsePeriod,
  readVerificationConfig,
  safeSegment,
  writeVerificationConfig,
} from './truth-scorer.js';
export type {
  AgentReliability,
  AgentReport,
  EvidenceQuery,
  TruthClaim,
  TruthComparison,
  TruthEvaluation,
  TruthEvidence,
  TruthReality,
  TruthReport,
  TruthScoreRecord,
  TruthScorerOptions,
  TruthTrend,
  TruthWeights,
  VerificationConfig,
  VerificationMode,
} from './truth-scorer.js';
