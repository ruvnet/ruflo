/**
 * Regression guard for #3064 — `hooks_post-task` silently dropped the
 * routing-outcome write when `--agent` contained a colon.
 *
 * The narrow ad-hoc regex `/^[a-zA-Z0-9_-]+$/` at the write gate rejected
 * every Claude Code plugin agent (which are always namespaced
 * `plugin:agent` — e.g. `ruflo-core:reviewer`, `feature-dev:code-explorer`),
 * so any project driving `post-task` from a `PostToolUse:Task` hook fed
 * the router zero usable signal from plugin agents.
 *
 * The canonical `validateIdentifier()` check earlier in the handler
 * already allows `:` and `.` (IDENTIFIER_RE in validate-input.ts), so the
 * redundant narrow regex was simply removed. This test locks in that
 * colon-namespaced agents now produce a routing-outcomes.json append.
 *
 * The outcomes file is resolved per call against the project root, so cwd
 * stays inside the temp project for the whole file. The project carries a
 * `claude-flow.config.json` marker, and the last cases run from a
 * subdirectory to check the write still lands at the root.
 */

import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Move cwd into a temp dir BEFORE the dynamic import below runs — otherwise
// the routing-outcomes file gets written into whatever cwd vitest ran from.
const testRoot = mkdtempSync(join(tmpdir(), 'ruflo-3064-'));
writeFileSync(join(testRoot, 'claude-flow.config.json'), '{}');
const origCwd = process.cwd();
process.chdir(testRoot);

const bridgeRecordFeedback = vi.fn(async () => ({ success: true, controller: 'mock', updated: 1 }));
const bridgeRecordCausalEdge = vi.fn(async () => ({ success: true, controller: 'mock' }));
const bridgeStoreEntry = vi.fn(async () => ({ success: true, controller: 'mock' }));

vi.mock('../src/memory/memory-bridge.js', () => ({
  bridgeRecordFeedback,
  bridgeRecordCausalEdge,
  bridgeStoreEntry,
}));

vi.mock('../src/memory/intelligence.js', () => ({
  recordTrajectory: vi.fn(async () => undefined),
}));
vi.mock('../src/memory/graph-edge-writer.js', () => ({
  insertGraphEdge: vi.fn(async () => undefined),
}));

const { hooksPostTask } = await import('../src/mcp-tools/hooks-tools.js');

const outcomesPath = join(testRoot, '.claude-flow', 'routing-outcomes.json');

function readOutcomes(): Array<{ task: string; agent: string; success: boolean }> {
  if (!existsSync(outcomesPath)) return [];
  const raw = JSON.parse(readFileSync(outcomesPath, 'utf-8'));
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.outcomes)) return raw.outcomes;
  return [];
}

beforeEach(() => {
  process.chdir(testRoot);
  // Fresh outcomes file per test so counts start at 0.
  mkdirSync(join(testRoot, '.claude-flow'), { recursive: true });
  writeFileSync(outcomesPath, JSON.stringify({ outcomes: [] }));
});

afterAll(() => {
  process.chdir(origCwd);
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('#3064 — hooks_post-task accepts colon-namespaced plugin agents', () => {
  const cases = [
    { label: 'plain identifier (baseline)', agent: 'reviewer' },
    { label: 'hyphenated identifier (baseline)', agent: 'ruflo-core-reviewer' },
    { label: 'colon-namespaced plugin agent (bug case)', agent: 'ruflo-core:reviewer' },
    { label: 'nested colon-namespaced plugin agent', agent: 'feature-dev:code-explorer' },
  ];

  for (const { label, agent } of cases) {
    it(`records the routing outcome for ${label}: "${agent}"`, async () => {
      const taskId = `probe-${agent.replace(/[^a-z0-9]/gi, '_')}`;

      await hooksPostTask.handler({
        taskId,
        task: `test task for ${agent}`,
        agent,
        success: true,
        quality: 0.85,
      });

      const outcomes = readOutcomes();
      expect(outcomes.length).toBe(1);

      const [only] = outcomes;
      expect(only.agent).toBe(agent);
      expect(only.success).toBe(true);
      expect(only.task).toBe(`test task for ${agent}`);
    });
  }
});

describe('hooks_post-task routing outcomes file', () => {
  it('writes to the project root when the server runs in a subdirectory', async () => {
    const sub = join(testRoot, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    process.chdir(sub);
    // A server whose process starts in the subdirectory (fresh module load there).
    vi.resetModules();
    const fresh = await import('../src/mcp-tools/hooks-tools.js');
    await fresh.hooksPostTask.handler({ taskId: 'sub-1', task: 'fix the parser', agent: 'coder', success: true });
    expect(readOutcomes().map(o => o.task)).toEqual(['fix the parser']);
    expect(existsSync(join(sub, '.claude-flow', 'routing-outcomes.json'))).toBe(false);
  });

  it('says why nothing was learned when task or agent is missing', async () => {
    const res = await hooksPostTask.handler({ taskId: 'no-agent', task: 'fix the parser', success: true }) as {
      learningUpdates: { outcomePersisted: boolean; outcomeSkipped?: string };
    };
    expect(res.learningUpdates.outcomePersisted).toBe(false);
    expect(res.learningUpdates.outcomeSkipped).toMatch(/missing: agent/);
    expect(readOutcomes()).toEqual([]);

    const full = await hooksPostTask.handler({ taskId: 'both', task: 'fix it', agent: 'coder', success: true }) as {
      learningUpdates: { outcomeSkipped?: string };
    };
    expect(full.learningUpdates.outcomeSkipped).toBeUndefined();
  });
});
