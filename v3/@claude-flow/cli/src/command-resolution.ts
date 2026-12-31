/**
 * Resolve which (sub)command an invocation targets.
 *
 * The parser reports the matched command path (for example
 * ['hooks', 'transfer', 'store', 'search']) and the remaining positional arguments.
 * Resolution walks the whole path through each command's `subcommands`, so a command
 * can sit at any depth. #4157: it used to stop two levels below the top-level command,
 * so `hooks transfer store search` ran the `store` help instead of `search`.
 */
import type { Command } from './types.js';

const matches = (sc: Command, name: string): boolean => sc.name === name || !!sc.aliases?.includes(name);

// These top-level parents intentionally consume free positional arguments in their actions.
const POSITIONAL_PARENT_COMMANDS = new Set(['route']);

export function findUnknownSubcommand(
  target: Command,
  args: string[],
  pairLegacyStart = false,
): { word: string; target: Command; path: string[] } | undefined {
  let current = target;
  let remaining = args;
  const path: string[] = [];

  while (current.subcommands?.length && remaining[0]) {
    if (POSITIONAL_PARENT_COMMANDS.has(current.name) || (current.name === 'pair' && pairLegacyStart)) {
      return undefined;
    }
    // A flag can interrupt parser path folding, leaving real children in positional args.
    const next = current.subcommands.find((subcommand) => matches(subcommand, remaining[0]));
    if (!next) return { word: remaining[0], target: current, path };
    path.push(remaining[0]);
    current = next;
    remaining = remaining.slice(1);
  }
  return undefined;
}

export function resolveTargetCommand(
  command: Command,
  commandPath: string[],
  positional: string[],
): { target: Command; args: string[] } {
  let target = command;

  if (commandPath.length > 1 && command.subcommands) {
    // The parser already removed the path from `positional`.
    for (const name of commandPath.slice(1)) {
      const next = target.subcommands?.find((sc) => matches(sc, name));
      if (!next) break;
      target = next;
    }
    return { target, args: positional };
  }

  // Positional form: the path only named the top-level command.
  let args = positional;
  while (args.length > 0 && target.subcommands) {
    const next = target.subcommands.find((sc) => matches(sc, args[0]));
    if (!next) break;
    target = next;
    args = args.slice(1);
  }
  return { target, args };
}
