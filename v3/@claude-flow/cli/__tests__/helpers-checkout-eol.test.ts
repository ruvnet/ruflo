/**
 * The signed helpers manifest pins the sha256 of each critical helper's
 * committed bytes. A checkout that converts line endings (Git for Windows
 * defaults to core.autocrlf=true) changes those bytes, so every helper then
 * fails the integrity check and the CLI warns of tampering on each run.
 * .gitattributes must keep both helper directories byte-for-byte.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const HELPER_DIRS = ['.claude/helpers', 'v3/@claude-flow/cli/.claude/helpers'];

function repoRoot(): string | null {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: CLI_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
}

const root = repoRoot();

describe.skipIf(!root)('helper files keep their committed bytes on checkout', () => {
  it.each(['true', 'false'])('core.autocrlf=%s checks out every helper unchanged', (autocrlf) => {
    const git = (args: string[], encoding: 'utf8' | 'buffer' = 'utf8') =>
      execFileSync('git', ['-c', `core.autocrlf=${autocrlf}`, '-c', 'core.eol=crlf', ...args], { cwd: root!, encoding: encoding as BufferEncoding, maxBuffer: 64 * 1024 * 1024 });
    const files = (git(['ls-files', '-z', '--', ...HELPER_DIRS]) as string).split('\0').filter(Boolean);
    expect(files.length).toBeGreaterThan(8);
    const out = mkdtempSync(join(tmpdir(), 'helpers-eol-'));
    try {
      git(['checkout-index', '-f', `--prefix=${out.replace(/\\/g, '/')}/`, '--', ...files]);
      const changed = files.filter((f) => {
        const committed = execFileSync('git', ['cat-file', 'blob', `:${f}`], { cwd: root!, maxBuffer: 64 * 1024 * 1024 });
        return !readFileSync(join(out, f)).equals(committed);
      });
      expect(changed).toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
