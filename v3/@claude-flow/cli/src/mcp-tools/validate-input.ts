/**
 * Input Validation for MCP Tools — re-export shim (ADR-100, alpha.5).
 *
 * Authoritative source: @claude-flow/cli-core/mcp-tools/validate-input.
 * Was a 256-line byte-identical copy. Loads @claude-flow/security validators
 * when available, with lightweight fallback otherwise.
 */

import {
  validateIdentifier as coreValidateIdentifier,
  type ValidationResult,
} from '@claude-flow/cli-core/mcp-tools/validate-input';

export * from '@claude-flow/cli-core/mcp-tools/validate-input';

/**
 * Names that resolve to Object.prototype or a built-in when used as a key on a
 * plain object. Identifiers key the JSON record stores, so they are refused.
 * Move this check into cli-core on its next release.
 */
const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function validateIdentifier(value: unknown, label: string): ValidationResult {
  const result = coreValidateIdentifier(value, label);
  if (result.valid && RESERVED_KEYS.has(result.sanitized)) {
    return { valid: false, sanitized: '', error: `${label} must not be a reserved name (${result.sanitized})` };
  }
  return result;
}

// Temporary CLI-boundary path validation (#5218). cli-core's current
// `/\.\.[/\\]/` accepts a bare or trailing `..` and false-rejects `.../x`;
// cli-core is a non-bundled leaf, so its source change needs a version bump
// and a publish first. This keeps the exact core checks (4096 chars, shell
// metacharacters, backslash-to-slash sanitization) with the segment rule
// already used by managed-agent-tools.ts and sona-optimizer.ts. Remove this
// override when cli-core ships the same check.
const PATH_TRAVERSAL_SEGMENT = /(?:^|[/\\])\.\.(?:$|[/\\])/;
const PATH_SHELL_META = /[;&|`$(){}[\]<>!#]/;

/**
 * A path that starts with two separators is a UNC path (`\\host\share`,
 * `//host/share`) or a Win32 device or long path (`\\.\`, `\\?\`). On Windows,
 * opening, stat-ing or resolving one makes the OS connect to that host over
 * SMB and offer the user's credentials, so tool input naming one is refused
 * from the string alone, before any filesystem call.
 */
export function isNetworkOrDevicePath(value: string): boolean {
  return /^[\\/]{2}/.test(value);
}

export function validatePath(value: unknown, label: string): ValidationResult {
  if (typeof value !== 'string' || value.length === 0) {
    return { valid: false, sanitized: '', error: `${label} must be a non-empty string` };
  }
  if (value.length > 4096) {
    return { valid: false, sanitized: '', error: `${label} exceeds 4096 characters` };
  }
  if (PATH_TRAVERSAL_SEGMENT.test(value)) {
    return { valid: false, sanitized: '', error: `${label} contains path traversal (..)` };
  }
  if (PATH_SHELL_META.test(value)) {
    return { valid: false, sanitized: '', error: `${label} contains shell metacharacters` };
  }
  return { valid: true, sanitized: value.replace(/\\/g, '/') };
}

/**
 * validatePath for a path the tool itself opens, lists or stats: it also
 * refuses a network or device path. validatePath alone accepts UNC paths
 * (#2352: hook events name files of a project that lives on a network share).
 */
export function validateLocalPath(value: unknown, label: string): ValidationResult {
  const v = validatePath(value, label);
  if (v.valid && isNetworkOrDevicePath(v.sanitized)) {
    return { valid: false, sanitized: '', error: `${label} must not be a network or device path` };
  }
  return v;
}
