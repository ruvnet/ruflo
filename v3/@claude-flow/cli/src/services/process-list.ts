/**
 * List running processes by command line.
 *
 * POSIX reads `ps -eo pid,command`. Windows reads Win32_Process.CommandLine
 * through PowerShell: `tasklist` has no command-line column, and its /v
 * "Window Title" is "N/A" for background processes such as a detached daemon,
 * so matching on it never finds one.
 */
import { execFile } from 'child_process';

export interface ProcessEntry {
  pid: number;
  commandLine: string;
}

/** Characters allowed in a search string; keeps it safe inside WQL and PowerShell. */
const SAFE_NEEDLE = /^[A-Za-z0-9 ._:/@-]+$/;

const TIMEOUT_MS = 15_000;
const MAX_BUFFER = 16 * 1024 * 1024;

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      file,
      args,
      { encoding: 'utf-8', timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: MAX_BUFFER },
      (error, stdout) => (error ? reject(error) : resolvePromise(stdout)),
    );
  });
}

function validPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

/** Parse `ps -eo pid,command` output, keeping lines that contain `needle`. */
export function parsePsOutput(out: string, needle: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.includes(needle)) continue;
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (validPid(pid)) entries.push({ pid, commandLine: m[2] });
  }
  return entries;
}

/** Parse the JSON that `ConvertTo-Json` prints for Win32_Process rows. */
export function parseWin32ProcessJson(out: string): ProcessEntry[] {
  const text = out.trim();
  if (!text) return [];
  const parsed: unknown = JSON.parse(text);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const entries: ProcessEntry[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const { ProcessId, CommandLine } = row as { ProcessId?: unknown; CommandLine?: unknown };
    const pid = Number(ProcessId);
    // CommandLine is null for processes we may not inspect (other users, elevated).
    if (validPid(pid) && typeof CommandLine === 'string') {
      entries.push({ pid, commandLine: CommandLine });
    }
  }
  return entries;
}

function win32Script(needle: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `$rows = @(Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%${needle}%'" |`,
    '  Where-Object { $_.ProcessId -ne $PID } |',
    '  Select-Object ProcessId, CommandLine)',
    'ConvertTo-Json -Compress -InputObject $rows',
  ].join('\n');
}

/**
 * Processes whose command line contains `needle`, with their full command
 * lines. Rejects (rather than returning an empty list) when the process table
 * cannot be read, so callers can tell "none running" from "could not look".
 */
export async function listProcessesMatching(
  needle: string,
  platform: NodeJS.Platform = process.platform,
): Promise<ProcessEntry[]> {
  if (!SAFE_NEEDLE.test(needle)) {
    throw new Error(`Unsupported characters in process search string: ${JSON.stringify(needle)}`);
  }
  if (platform === 'win32') {
    const out = await run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', win32Script(needle),
    ]);
    // WQL treats _ as a wildcard, so check the literal match here as well.
    return parseWin32ProcessJson(out).filter((e) => e.commandLine.includes(needle));
  }
  return parsePsOutput(await run('ps', ['-eo', 'pid,command']), needle);
}
