/**
 * #1861: `doctor --fix`'s Version Freshness suggestion told users to run
 * `npx -y @claude-flow/cli@latest` (or `npm update @claude-flow/cli`), but
 * users invoke this CLI as `ruflo`, not `@claude-flow/cli`. The registry
 * query itself must stay against `@claude-flow/cli@latest` (#5079 — that's
 * the package whose dist-tags are real), but the fix command shown to the
 * user should match the branding they actually run.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// doctor's checks live in commands/doctor-checks/ (#4773)
const commandsDir = fileURLToPath(new URL('../src/commands/', import.meta.url));
const checksDir = join(commandsDir, 'doctor-checks');
const source = [
  join(commandsDir, 'doctor.ts'),
  ...readdirSync(checksDir).filter(f => f.endsWith('.ts')).map(f => join(checksDir, f)),
].map(f => readFileSync(f, 'utf-8')).join('\n');

describe('#1861 Version Freshness fix suggestion uses ruflo branding', () => {
  it('suggests the npx-cache-clear fix against ruflo, not @claude-flow/cli', () => {
    expect(source).toContain("'rm -rf ~/.npm/_npx/* && npx -y ruflo@latest'");
    expect(source).not.toContain("npx -y @claude-flow/cli@latest'");
  });

  it('suggests npm update against ruflo, not @claude-flow/cli', () => {
    expect(source).toContain("'npm update ruflo'");
    expect(source).not.toContain("'npm update @claude-flow/cli'");
  });

  it('still queries the registry against @claude-flow/cli@latest (#5079 — unchanged)', () => {
    expect(source).toContain("VERSION_FRESHNESS_QUERY = 'npm view @claude-flow/cli@latest version'");
  });
});
