/**
 * Where a stuck CLI user goes for help. The one copy of the support address:
 * the root help footer, unexpected-error output, and the bind broker-review
 * path all read it from here.
 */

import { error } from './utils/output';
import { cliInvocation } from './utils/invocation';
import { EXIT, recordError } from './utils/envelope';
import { NonInteractiveError } from './utils/prompt-guard';
import { KeylessApiError } from './utils/keyless';

export const SUPPORT_EMAIL = 'support@delegancebrokerage.com';

/** One line: `Need help? Email support@... or run "delegance feedback".` */
export function supportLine(): string {
  return `Need help? Email ${SUPPORT_EMAIL} or run "${cliInvocation()} feedback".`;
}

/** Ctrl+C inside an inquirer prompt rejects with one of these. */
export function isPromptExit(err: unknown): boolean {
  return err instanceof Error && (err.name === 'ExitPromptError' || /force closed/i.test(err.message));
}

/**
 * Last stop for an error no command caught. Prints the message and the
 * support line instead of a Node stack trace (the stack still prints with
 * DEBUG or VERBOSE set) and returns the exit code. Ctrl+C in a prompt exits
 * 130 with no message. A prompt with no terminal is a usage error (exit 2)
 * naming the flags to pass, not an unexpected one.
 */
export function reportUncaughtError(err: unknown, env: NodeJS.ProcessEnv = process.env): number {
  if (isPromptExit(err)) {
    recordError({ code: 'interrupted', message: 'Interrupted', exitCode: EXIT.interrupted });
    return EXIT.interrupted;
  }
  if (err instanceof NonInteractiveError) {
    recordError({ code: 'missing_input', message: err.message, missing: err.missing, exitCode: EXIT.usage });
    error(err.message);
    return EXIT.usage;
  }
  if (err instanceof KeylessApiError) {
    const exitCode = err.status === 429 ? EXIT.rateLimited : err.status === 503 ? EXIT.unavailable : err.status < 500 ? EXIT.usage : EXIT.error;
    recordError({ code: err.code, message: err.message, traceId: err.traceId, exitCode });
    error(err.message);
    return exitCode;
  }
  recordError({ code: 'unexpected', message: err instanceof Error ? err.message : String(err), exitCode: EXIT.error });
  error('Unexpected error', err instanceof Error ? err.message : String(err));
  if ((env.DEBUG || env.VERBOSE) && err instanceof Error && err.stack) console.error(err.stack);
  console.error(supportLine());
  return EXIT.error;
}
