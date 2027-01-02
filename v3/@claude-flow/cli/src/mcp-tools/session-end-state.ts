/**
 * Persist the ended session record for `hooks session-end --save-state` (#5729).
 *
 * The record goes to `.claude-flow/sessions/<id>.json`: the directory the
 * session helper archives ended sessions into and the one `session list` /
 * `session restore` read. Only the loaded session record and counts measured
 * from real state are written (#3063: no invented values).
 */
import { join } from 'path';
import { getProjectCwd } from './types.js';
import { mkdirRestricted, writeFileRestricted } from '../fs-secure.js';
import { realpathNearest, isInsideRealRoot } from './realpath-containment.js';

export interface EndedSessionRecord {
  /** Fields read from .claude-flow/sessions/current.json. */
  session: Record<string, unknown> & { id: string };
  endedAt: number;
  duration: number;
  summary: string;
  activity: Record<string, number>;
}

export type SaveSessionStateResult =
  | { stateSaved: true; statePath: string }
  | { stateSaved: false; stateError: string };

/**
 * current.json is project content, so its id must not choose the path:
 * same sanitizing rule as session-tools getSessionPath().
 */
export function sessionStateFileName(sessionId: string): string {
  return `${sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
}

/** Write the record atomically; report failure instead of throwing. */
export function saveEndedSessionState(record: EndedSessionRecord): SaveSessionStateResult {
  try {
    const root = getProjectCwd();
    const dir = join(root, '.claude-flow', 'sessions');
    const target = join(dir, sessionStateFileName(record.session.id));
    // A symlinked .claude-flow or sessions dir must not redirect the write
    // outside the project (CWE-59).
    if (!isInsideRealRoot(realpathNearest(root), target)) {
      return { stateSaved: false, stateError: 'session state path resolves outside the project' };
    }
    mkdirRestricted(dir);
    const payload = {
      ...record.session,
      endedAt: new Date(record.endedAt).toISOString(),
      duration: record.duration,
      summary: record.summary,
      activity: record.activity,
    };
    // Temp file + fsync + rename (fs-secure); honours opt-in encrypt-at-rest
    // the same way session_save does, and session_list/restore read both.
    writeFileRestricted(target, JSON.stringify(payload, null, 2), { encrypt: true });
    return { stateSaved: true, statePath: target };
  } catch (err) {
    return { stateSaved: false, stateError: err instanceof Error ? err.message : String(err) };
  }
}
