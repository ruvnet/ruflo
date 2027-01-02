import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/memory/memory-bridge.js', () => ({
  bridgeSessionEnd: vi.fn().mockResolvedValue(null),
  shutdownBridge: vi.fn().mockResolvedValue(undefined),
}));

import { hooksSessionEnd } from '../src/mcp-tools/hooks-tools.js';
import { sessionTools } from '../src/mcp-tools/session-tools.js';

// #5729: `hooks session-end --save-state` printed a path nothing ever wrote.
describe('hooks session-end writes the state file it reports (#5729)', () => {
  const sessionId = 'session-1767300000000';
  let workdir: string;
  let outside: string;
  let previousCwd: string | undefined;

  const sessionsDir = () => join(workdir, '.claude-flow', 'sessions');
  const end = (saveState = true) =>
    hooksSessionEnd.handler({ saveState, stopDaemon: false }) as Promise<Record<string, any>>;

  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), 'ruflo-5729-'));
    outside = mkdtempSync(join(tmpdir(), 'ruflo-5729-outside-'));
    previousCwd = process.env.CLAUDE_FLOW_CWD;
    process.env.CLAUDE_FLOW_CWD = workdir;
    mkdirSync(sessionsDir(), { recursive: true });
    writeFileSync(join(sessionsDir(), 'current.json'), JSON.stringify({
      id: sessionId,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      platform: 'linux',
      metrics: { edits: 2, commands: 1, tasks: 0, errors: 0 },
    }));
  });

  afterEach(() => {
    rmSync(workdir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    if (previousCwd === undefined) delete process.env.CLAUDE_FLOW_CWD;
    else process.env.CLAUDE_FLOW_CWD = previousCwd;
  });

  it('writes the file at the returned path, and it parses to the real session record', async () => {
    const result = await end();

    expect(result.stateSaved).toBe(true);
    expect(result.statePath).toBe(join(sessionsDir(), `${sessionId}.json`));
    expect(existsSync(result.statePath)).toBe(true);
    const saved = JSON.parse(readFileSync(result.statePath, 'utf-8'));
    expect(saved).toMatchObject({
      id: sessionId,
      platform: 'linux',
      duration: result.duration,
      activity: { editsRecorded: 2, commandsRecorded: 1, tasksCompleted: 0 },
    });
    expect(Number.isFinite(Date.parse(saved.endedAt))).toBe(true);
    expect(saved.summary).toContain('2 edits recorded');
  });

  it('is readable by the session store that `session list` / `session info` use', async () => {
    const result = await end();
    const info = sessionTools.find(t => t.name === 'session_info')!;
    const found = await info.handler({ sessionId }) as Record<string, any>;
    expect(found.error).toBeUndefined();
    expect(found.sessionId).toBe(sessionId);
    expect(found.path).toBe(result.statePath);
  });

  it('claims no path when saveState is false', async () => {
    const result = await end(false);
    expect(result.stateSaved).toBe(false);
    expect(result.statePath).toBeUndefined();
    expect(existsSync(join(sessionsDir(), `${sessionId}.json`))).toBe(false);
  });

  it('reports a failed write instead of printing a path', async () => {
    // A directory at the target name makes the atomic rename fail.
    mkdirSync(join(sessionsDir(), `${sessionId}.json`));
    const result = await end();
    expect(result.stateSaved).toBe(false);
    expect(result.statePath).toBeUndefined();
    expect(typeof result.stateError).toBe('string');
    expect(result.stateError.length).toBeGreaterThan(0);
  });

  it('refuses to write through a symlinked sessions dir that leaves the project', async () => {
    writeFileSync(join(outside, 'current.json'), readFileSync(join(sessionsDir(), 'current.json')));
    rmSync(sessionsDir(), { recursive: true, force: true });
    symlinkSync(outside, sessionsDir());
    const result = await end();
    expect(result.stateSaved).toBe(false);
    expect(result.stateError).toMatch(/outside the project/);
    expect(existsSync(join(outside, `${sessionId}.json`))).toBe(false);
  });

  it('cannot be steered outside the sessions dir by a crafted id', async () => {
    writeFileSync(join(sessionsDir(), 'current.json'), JSON.stringify({
      id: '../../escape',
      startedAt: new Date().toISOString(),
    }));
    const result = await end();
    expect(result.stateSaved).toBe(true);
    expect(result.statePath).toBe(join(sessionsDir(), '______escape.json'));
    expect(existsSync(join(workdir, 'escape.json'))).toBe(false);
  });
});
