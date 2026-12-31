/**
 * V3 Init Module
 * Comprehensive initialization system for Claude Code integration
 */

// Types
export {
  type InitOptions,
  type InitComponents,
  type InitResult,
  type HooksConfig,
  type SkillsConfig,
  type CommandsConfig,
  type AgentsConfig,
  type StatuslineConfig,
  type MCPConfig,
  type RuntimeConfig,
  type EmbeddingsConfig,
  type PlatformInfo,
  DEFAULT_INIT_OPTIONS,
  MINIMAL_INIT_OPTIONS,
  FULL_INIT_OPTIONS,
  detectPlatform,
} from './types.js';

// Generators
export {
  generateSettings,
  generateSettingsJson,
} from './settings-generator.js';

export {
  generateMCPConfig,
  generateMCPJson,
  generateMCPCommands,
} from './mcp-generator.js';

export {
  generateStatuslineScript,
  generateStatuslineHook,
} from './statusline-generator.js';

export {
  generatePreCommitHook,
  generatePostCommitHook,
  generateSessionManager,
  generateAgentRouter,
  generateMemoryHelper,
  generateHelpers,
  generateWindowsDaemonManager,
  generateWindowsBatchWrapper,
  generateCrossPlatformSessionManager,
} from './helpers-generator.js';

export {
  generateClaudeMd,
  generateMinimalClaudeMd,
  generateDualClaudeMd,
  CLAUDE_MD_TEMPLATES,
} from './claudemd-generator.js';

// #2638 dual-host instructions (AGENTS.md is the single source)
export { finalizeDualInstructions, type DualFinalizeOutcome } from './dual-instructions.js';

// #2640 init defers to installed ruflo plugins
export { detectRufloPlugins, formatPluginDedupSummary, RUFLO_CORE_PLUGIN } from './plugin-dedup.js';

// Main executor
export { executeInit, executeUpgrade, executeUpgradeWithMissing, default } from './executor.js';
export type { UpgradeResult } from './executor.js';

// Grok Build host (ADR-402)
export { executeGrokInit } from './grok-generator.js';
export type { GrokInitOptions, GrokInitResult } from './grok-generator.js';

// Command Code host
export {
  executeCommandCodeInit,
  commandCodeTemplatesRoot,
  commandCodeHookCommand,
  commandCodeHookSet,
  mergeCommandCodeSettings,
  mergeCommandCodeMcp,
  mergeCommandCodeMemory,
  COMMANDCODE_SKILLS,
} from './commandcode-generator.js';
export type { CommandCodeInitOptions, CommandCodeInitResult } from './commandcode-generator.js';
