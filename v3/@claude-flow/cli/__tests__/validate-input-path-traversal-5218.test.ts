/**
 * #5218: the CLI boundary must reject a standalone `..` segment at any
 * position. cli-core's current `/\.\.[/\\]/` misses a leading or trailing
 * `..`, while the CLI shim covers every MCP tool until cli-core's next leaf
 * release carries the same segment rule.
 */
import { describe, it, expect } from 'vitest';
import { validatePath } from '../src/mcp-tools/validate-input.js';

describe('validatePath standalone .. segments (#5218)', () => {
  it.each(['..', 'src/..', 'src\\..', 'a/../b', 'a\\..\\b', '../etc/passwd', '..\\windows\\system32'])(
    'rejects %s',
    (value) => {
      const result = validatePath(value, 'filePath');
      expect(result.valid).toBe(false);
      expect(result.error).toMatch(/path traversal/);
    },
  );

  it.each(['a..b/c', '.../x', '/home/u/repo/file.ts', 'E:\\Repos\\my-app\\file.ts', 'app/page.tsx'])(
    'accepts %s',
    (value) => {
      expect(validatePath(value, 'filePath').valid).toBe(true);
    },
  );
});
