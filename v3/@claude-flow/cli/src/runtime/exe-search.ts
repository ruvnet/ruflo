/**
 * Keep Windows from running a program out of the project directory.
 *
 * For a bare command name (`git`, `gh`, `agent-browser`, `npx`),
 * CreateProcess, libuv's spawn and cmd.exe look in the current directory
 * before PATH. ruflo runs with the opened project as its working directory,
 * so a `git.exe` or `agent-browser.exe` committed to a repository would run
 * in place of the real program. The documented
 * NoDefaultCurrentDirectoryInExePath switch turns that lookup off for this
 * process and every child it starts. (where.exe ignores it: see
 * runtime/browser-command.ts.)
 *
 * Importing this module applies the switch. mcp-client imports it first,
 * because it probes `agent-browser` while it loads; bin/cli.js and
 * ruflo/bin/ruflo.js set the same switch inline before loading anything, so
 * they still start without dist/.
 */

export const NO_CWD_EXE_SEARCH = 'NoDefaultCurrentDirectoryInExePath';

export function disableCwdExecutableSearch(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') env[NO_CWD_EXE_SEARCH] = '1';
}

disableCwdExecutableSearch();
