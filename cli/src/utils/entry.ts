/**
 * Process-level plumbing for the bin entry: the exit hook that closes the
 * --json envelope, and commander's parse errors as usage errors (exit 2) with
 * the missing flag named. Kept out of bin/ so tests can drive it.
 */

import { Command, CommanderError } from 'commander';
import { EXIT, finalizeEnvelope, recordError } from './envelope';

const PATCHED = Symbol.for('delegance.envelopeExit');

/** Wrap process.exit so every exit path prints the pending envelope first. */
export function installEnvelopeExit(): void {
  const proc = process as unknown as { exit: (code?: number) => never } & Record<symbol, unknown>;
  if (proc[PATCHED]) return;
  const real = process.exit.bind(process);
  proc.exit = ((code?: number) => {
    const resolved = typeof code === 'number' ? code : Number(process.exitCode ?? 0);
    finalizeEnvelope(resolved);
    return real(resolved);
  }) as (code?: number) => never;
  proc[PATCHED] = true;
}

/** `quote start` from argv: the leading words before the first flag. Best effort. */
export function guessCommandFromArgv(argv: readonly string[]): string {
  const words: string[] = [];
  for (const a of argv.slice(2)) {
    if (a.startsWith('-') || words.length === 2) break;
    words.push(a);
  }
  return words.join(' ');
}

/**
 * Commander's own errors as a usage failure. Help and --version are not
 * failures. Returns the exit code. Exported for tests.
 */
export function commanderFailure(err: CommanderError): number {
  if (err.code === 'commander.helpDisplayed' || err.code === 'commander.help' || err.code === 'commander.version') return EXIT.ok;
  // Only a missing flag or argument names something to add; an unknown option names something to drop.
  const isMissing = ['commander.missingMandatoryOptionValue', 'commander.optionMissingArgument', 'commander.missingArgument'].includes(err.code);
  const flags = isMissing ? [...err.message.matchAll(/'(?:-\w, )?(--[\w-]+)/g)].map((m) => m[1]) : [];
  const args = isMissing ? [...err.message.matchAll(/argument '([\w.-]+)'/g)].map((m) => `<${m[1]}>`) : [];
  const missing = [...new Set([...flags, ...args])];
  const code = err.code === 'commander.unknownCommand' ? 'unknown_command'
    : err.code === 'commander.unknownOption' ? 'unknown_option'
      : missing.length ? 'missing_input' : 'invalid_input';
  recordError({
    code,
    message: err.message.replace(/^error:\s*/, ''),
    ...(missing.length ? { missing } : {}),
    hint: 'Run the command with --help for its flags, or "delegance agent-guide".',
    exitCode: EXIT.usage,
  });
  return EXIT.usage;
}

/** Make every command throw a CommanderError instead of calling process.exit. */
export function throwOnParseErrors(root: Command): void {
  const visit = (c: Command) => {
    c.exitOverride();
    c.commands.forEach(visit);
  };
  visit(root);
}
