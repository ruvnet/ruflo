/**
 * The coordination store read any failure (a torn or hand-edited file) as an
 * empty store, and the next write put that empty store over the file: adding
 * one node to a corrupt store of five reported success with totalNodes 1, and
 * the five were gone with no backup. Only a missing file is empty now; a
 * corrupt one is copied aside, left in place, and every call reports the error.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalProjectCwd = process.env.CLAUDE_FLOW_CWD;
let scratch: string;
let storePath: string;

async function nodeTool(input: Record<string, unknown>) {
  const { coordinationTools } = await import('../src/mcp-tools/coordination-tools.js');
  return coordinationTools.find((t) => t.name === 'coordination_node')!.handler(input) as Promise<Record<string, any>>;
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'ruflo-coord-corrupt-'));
  process.env.CLAUDE_FLOW_CWD = scratch;
  storePath = join(scratch, '.claude-flow', 'coordination', 'store.json');
});
afterEach(() => {
  if (originalProjectCwd === undefined) delete process.env.CLAUDE_FLOW_CWD;
  else process.env.CLAUDE_FLOW_CWD = originalProjectCwd;
  rmSync(scratch, { recursive: true, force: true });
});

describe('coordination store that does not parse', () => {
  it('refuses to write over it, keeps it, and backs it up', async () => {
    for (const nodeId of ['n1', 'n2', 'n3', 'n4', 'n5']) await nodeTool({ action: 'add', nodeId });
    const whole = readFileSync(storePath, 'utf8');
    const torn = whole.slice(0, -5);
    writeFileSync(storePath, torn);

    const added = await nodeTool({ action: 'add', nodeId: 'n9' });
    expect(added.success).toBe(false);
    expect(added.error).toMatch(/Invalid coordination store/);
    expect(readFileSync(storePath, 'utf8')).toBe(torn);
    const backups = readdirSync(join(scratch, '.claude-flow', 'coordination')).filter((f) => f.startsWith('store.json.corrupt-'));
    expect(backups).toHaveLength(1);
  });

  it('does not report an empty node list', async () => {
    mkdirSync(join(scratch, '.claude-flow', 'coordination'), { recursive: true });
    writeFileSync(storePath, '{"nodes": ');

    const listed = await nodeTool({ action: 'list' });
    expect(listed.success).toBe(false);
    expect(listed.nodes).toBeUndefined();
  });

  it('still starts empty when there is no store yet', async () => {
    const listed = await nodeTool({ action: 'list' });
    expect(listed).toMatchObject({ success: true, total: 0 });
  });
});
