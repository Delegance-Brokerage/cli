/**
 * The tail every failed command prints: the trace id on its own line (or a
 * plain statement that the request never reached Delegance), then how to send
 * it to us. A trace id appended to the end of a long message got lost, and a
 * network error had none at all, so a user could not tell us which request
 * failed. Spec: docs/superpowers/specs/2026-10-12-cli-quote-failure-harness-design.md
 * (section 5, "Visual treatment: CLI error block").
 */
import { DeleganceError } from '@delegance/sdk';
import { cliInvocation } from './invocation';
import { noteTraceId } from './last-command';
import { KeylessApiError } from './keyless';

/** The trace id an error carries, or null when the request never reached us. */
export function traceIdOf(err: unknown): string | null {
  if (!(err instanceof DeleganceError || err instanceof KeylessApiError)) return null;
  return typeof err.traceId === 'string' && err.traceId ? err.traceId : null;
}

/** True when Delegance answered with an HTTP status, trace id or not. */
function gotResponse(err: unknown): boolean {
  if (err instanceof KeylessApiError) return err.status > 0;
  return err instanceof DeleganceError && err.statusCode > 0;
}

/**
 * Connection errors that happen before a byte is sent: the name did not
 * resolve, or nothing listened. Only these prove the request never arrived.
 */
const PRE_SEND_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ERR_INVALID_URL']);

/** True when the error, or a cause it wraps, is a pre-send connection failure. */
function failedBeforeSending(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth += 1) {
    const { code } = cur as { code?: unknown };
    if (typeof code === 'string' && PRE_SEND_CODES.has(code)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** Lines printed after the error and its hint. Pure, exported for tests. */
export function errorTailLines(err: unknown): string[] {
  const traceId = traceIdOf(err);
  // A missing trace id alone never proves the request missed us: a connection
  // can drop after the server acted. Only a pre-send failure says it did not
  // arrive, and never when the SDK marked the write's outcome unknown: a
  // retry that failed before sending says nothing about the first attempt.
  // Read by field, as describeApiError does, for older SDK releases.
  const outcomeUnknown = err instanceof Error && (err as { outcome?: unknown }).outcome === 'unknown';
  const traceLine = traceId
    ? `Trace: ${traceId}`
    : gotResponse(err)
      ? 'No trace id: Delegance answered without one.'
      : !outcomeUnknown && failedBeforeSending(err)
        ? 'No trace id: the request did not reach Delegance.'
        : 'No trace id: no answer came back, so the request may have reached Delegance.';
  return [traceLine, `Send it to us: ${cliInvocation()} feedback "what happened" --include-last`];
}

/**
 * Print the tail to stderr, so a --json stdout stays parseable. Records the
 * trace id on the last command first, because the tail tells the user to run
 * `feedback --include-last`, which reads it from there.
 */
export function printErrorTail(err: unknown): void {
  noteTraceId(traceIdOf(err));
  errorTailLines(err).forEach((line) => console.error(line));
}
