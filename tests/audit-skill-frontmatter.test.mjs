import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const SCRIPT = fileURLToPath(new URL('../scripts/audit-skill-frontmatter.mjs', import.meta.url));

function audit(frontmatter) {
  const root = mkdtempSync(join(tmpdir(), 'ruflo-frontmatter-'));
  try {
    mkdirSync(join(root, 'example/skills/example'), { recursive: true });
    writeFileSync(join(root, 'example/skills/example/SKILL.md'), `---\nname: example\n${frontmatter}\nallowed-tools: Bash\n---\n`);
    return spawnSync(process.execPath, [SCRIPT, '--format', 'json', '--plugins-dir', root], { encoding: 'utf8' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('rejects the unquoted colon-space description that breaks skill loading', () => {
  const result = audit("description: Emits `worst: 'clean'|'high'`.");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /frontmatter YAML/);
  assert.match(result.stdout, /plain scalar/);
});

test('accepts the quoted and block-scalar forms of the same description', () => {
  for (const fm of [
    'description: "Emits `worst: clean|high`."',
    "description: 'Emits `worst: clean|high`.'",
    'description: >-\n  Emits `worst: clean|high`.',
  ]) {
    const result = audit(fm);
    assert.equal(result.status, 0, fm + result.stdout + result.stderr);
  }
});

test('does not silently accept duplicate description keys', () => {
  const result = audit('description: first\ndescription: second');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /duplicate key/);
});
