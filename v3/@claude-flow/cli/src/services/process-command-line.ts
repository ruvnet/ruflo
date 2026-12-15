/**
 * Command lines of live processes, so a PID read from a file can be checked
 * against what it names now before anything signals it.
 *
 * `.claude-flow/daemon.pid` and `.claude-flow/daemon-children.json` live in
 * the working tree: a PID in them may have been reused by an unrelated
 * process since it was written, or the file may have come with a cloned
 * repository. Callers signal a PID only when its command line is positively
 * what they expect; an unreadable command line counts as "not ours".
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const MAX_PID = 0x7fffffff;

/** Live command line for each PID that could be read; missing PIDs are not running or not readable. */
export function readCommandLines(pids: number[], platform: NodeJS.Platform = process.platform): Map<number, string> {
  const wanted = [...new Set(pids)].filter((pid) => Number.isInteger(pid) && pid > 0 && pid <= MAX_PID);
  const found = new Map<number, string>();
  if (wanted.length === 0) return found;
  if (platform === 'win32') return readWindowsCommandLines(wanted);
  for (const pid of wanted) {
    const line = readPosixCommandLine(pid);
    if (line) found.set(pid, line);
  }
  return found;
}

/** Command line of one live process, or null when it is not running or cannot be read. */
export function readCommandLine(pid: number, platform: NodeJS.Platform = process.platform): string | null {
  return readCommandLines([pid], platform).get(pid) ?? null;
}

/** A ruflo / claude-flow CLI process (any subcommand). */
export function isRufloCommandLine(commandLine: string): boolean {
  return /claude-flow|@claude-flow[\\/]cli|ruflo/i.test(commandLine);
}

/** A headless worker child as HeadlessWorkerExecutor spawns it: `claude --print --output-format json ...`. */
export function isHeadlessWorkerCommandLine(commandLine: string): boolean {
  return /claude/i.test(commandLine) && /(^|\s)--print(\s|$)/.test(commandLine) && /(^|\s)--output-format(\s|$)/.test(commandLine);
}

function readPosixCommandLine(pid: number): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
    const line = raw.split('\0').join(' ').trim();
    if (line) return line;
  } catch { /* not Linux, or the process is gone */ }
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * One PowerShell call for all PIDs. JSON keeps command lines that contain
 * newlines intact; a process whose command line Windows will not show (another
 * user's, or a protected one) comes back empty and is left out.
 */
function readWindowsCommandLines(pids: number[]): Map<number, string> {
  const found = new Map<number, string>();
  // The PIDs are validated integers, so the filter cannot carry anything else.
  const filter = pids.map((pid) => `ProcessId=${pid}`).join(' OR ');
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `$p = @(Get-CimInstance Win32_Process -Filter '${filter}' | Select-Object ProcessId, CommandLine)`,
    'if ($p.Count -gt 0) { [Console]::Out.Write((ConvertTo-Json -InputObject $p -Compress)) }',
  ].join('; ');
  let text: string;
  try {
    text = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf-8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return found;
  }
  let rows: unknown;
  try { rows = JSON.parse(text.trim() || '[]'); } catch { return found; }
  for (const row of Array.isArray(rows) ? rows : [rows]) {
    const { ProcessId: pid, CommandLine: line } = (row ?? {}) as { ProcessId?: unknown; CommandLine?: unknown };
    if (typeof pid === 'number' && typeof line === 'string' && line.trim()) found.set(pid, line.trim());
  }
  return found;
}
