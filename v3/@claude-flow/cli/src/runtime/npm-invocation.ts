/**
 * The command and args to spawn for an npm call on this platform.
 *
 * On Windows npm is a .cmd shim, which Node refuses to spawn directly
 * (CVE-2024-27980), so it goes through `cmd.exe /d /s /c` with array args.
 * Callers must validate every argument before it gets here.
 */
export function npmInvocation(args: string[], platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform !== 'win32') return ['npm', args];
  // cmd.exe treats an unquoted ^ as an escape ("@^1.0.0" would arrive as "@1.0.0"), so double it.
  // Node quotes arguments that contain whitespace, and ^ is literal inside quotes: leave those alone.
  const escaped = args.map((a) => (/[\s"]/.test(a) ? a : a.replace(/\^/g, '^^')));
  return ['cmd.exe', ['/d', '/s', '/c', 'npm', ...escaped]];
}
