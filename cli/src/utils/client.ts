/**
 * Shared SDK client + error reporting for CLI commands.
 */

import {
  DeleganceClient,
  DeleganceError,
  AuthenticationError,
  ForbiddenError,
  NotFoundError,
  NotImplementedError,
  RateLimitError,
} from '@delegance/sdk';
import { CLI_CLIENT_HEADERS } from '../version';
import { getApiKey, getBaseUrl, getConfigValue } from './config';
import { printErrorTail } from './render-error';
import { error, info } from './output';
import { noteTraceId } from './last-command';
import { cliInvocation, NPX_INVOCATION } from './invocation';
import { isPromptExit, supportLine } from '../support';
import { cliCommandTier, keyRequiredError } from '../access-tiers';
import { EXIT, currentCommand, recordError, type CliErrorInfo } from './envelope';
import { KeylessApiError } from './keyless';
import { NonInteractiveError } from './prompt-guard';
import { cachedKeylessTierEnabled } from './keyless-status';

export const PORTAL_URL = 'https://portal.delegancebrokerage.com';

/**
 * The refusal for a command that needs a credential this machine lacks. The
 * tier comes from the shared table (lib/agent-access/access-tiers.ts): bind
 * and pay need a verified email, servicing needs an API key. Exits 3.
 * "Quotes are free" appears only when the server said so: the root preAction
 * asks /api/v1/keyless/status before a keyless run reaches here.
 */
export function failKeyRequired(commandPath: string | null = currentCommand()): never {
  const tier = commandPath ? cliCommandTier(commandPath) : undefined;
  const npx = cliInvocation() === NPX_INVOCATION;
  const what = commandPath ? `"${commandPath}"` : 'This command';
  const refusal = keyRequiredError(tier === 'identity' ? 'identity' : 'servicing', what, { npx, keylessQuotes: cachedKeylessTierEnabled() });
  recordError({ code: refusal.code, message: refusal.message, fix: refusal.command, exitCode: EXIT.auth, details: { tier: refusal.tier, docs: refusal.docs } });
  error(tier === 'identity' ? 'Needs a verified email' : 'Needs an API key');
  info(refusal.message);
  info(`Run "${cliInvocation()} login" to sign in with your browser, or set DELEGANCE_API_KEY.`);
  process.exit(EXIT.auth);
}

/** Build an authenticated client, or exit with the key-required refusal. */
export function getClient(): DeleganceClient {
  const apiKey = getApiKey();
  if (!apiKey) failKeyRequired();

  return new DeleganceClient({
    apiKey,
    baseUrl: getBaseUrl(),
    headers: CLI_CLIENT_HEADERS,
  });
}

/** Resolve --company or the configured default, or exit with a hint. */
export function getCompanyId(options: { company?: string }): string {
  // A company is account data: with no key, the key is the first thing missing.
  if (!getApiKey()) failKeyRequired();
  const companyId = options.company || getConfigValue('defaultCompanyId');
  if (!companyId) {
    recordError({ code: 'missing_input', message: 'No company specified', missing: ['--company'], exitCode: EXIT.usage });
    error('No company specified');
    info(`Use --company <id> or set a default with "${cliInvocation()} company use <id>"`);
    process.exit(EXIT.usage);
  }
  return companyId;
}

/**
 * True when the user cannot fix the failure themselves: a 5xx other than 501,
 * no response at all (a network failure or a timeout), or an error that is
 * not from the API. A 4xx carries its own fix, so it gets no support line.
 */
export function isUnexpectedError(err: unknown): boolean {
  if (err instanceof DeleganceError) return err.statusCode === 0 || (err.statusCode >= 500 && err.statusCode !== 501);
  return true;
}

/**
 * Turn an SDK error into a message a person can act on. Returns the lines
 * to print so tests can assert on them without capturing stdout. `support`
 * is set only for an unexpected error (see isUnexpectedError).
 */
export function describeApiError(err: unknown): { message: string; hint?: string; support?: string } {
  const described = describeKnownError(err);
  return isUnexpectedError(err) ? { ...described, support: supportLine() } : described;
}

function describeKnownError(err: unknown): { message: string; hint?: string } {
  if (err instanceof NotImplementedError) {
    return { message: err.message, hint: `This is not available over the API yet. Use the portal: ${PORTAL_URL}` };
  }
  if (err instanceof AuthenticationError) {
    if (err.reason === 'key_expired' || err.reason === 'key_membership_revoked') {
      return { message: err.message, hint: `Run "${cliInvocation()} login" to sign in again.` };
    }
    return { message: err.message, hint: `Check your key with "${cliInvocation()} auth status", or log in again.` };
  }
  if (err instanceof ForbiddenError) {
    return { message: err.message, hint: 'Your API key lacks the scope for this command. Create a key with the right scope in the portal.' };
  }
  if (err instanceof RateLimitError) {
    const wait = err.retryAfter ? ` Retry in ${err.retryAfter}s.` : '';
    return { message: err.message, hint: `Rate limited.${wait}` };
  }
  if (err instanceof NotFoundError) {
    return { message: err.message };
  }
  // Read by field, not by class: a CLI may run against an older SDK release
  // that does not export OutcomeUnknownError.
  if (err instanceof Error && (err as { outcome?: unknown }).outcome === 'unknown') {
    return {
      message: err.message,
      hint: `The command may have gone through. Check with the matching list or status command (for example "${cliInvocation()} coi list") before you run it again.`,
    };
  }
  if (err instanceof Error) {
    return { message: err.message };
  }
  return { message: String(err) };
}

/**
 * The envelope error and exit code for any failure: an SDK error, a keyless
 * refusal, or a prompt with no terminal. Exported for tests.
 */
export function classifyError(err: unknown): Omit<CliErrorInfo, 'message' | 'hint'> {
  if (err instanceof NonInteractiveError) return { code: 'missing_input', missing: err.missing, exitCode: EXIT.usage };
  if (err instanceof KeylessApiError) {
    const b = err.body;
    const missing = Array.isArray(b.missing) ? (b.missing as unknown[]).filter((m): m is string => typeof m === 'string') : undefined;
    const upgrade = b.upgrade as { command?: string } | undefined;
    const exitCode = err.status === 429 ? EXIT.rateLimited
      : err.status === 401 || err.status === 403 ? EXIT.auth
        : err.status === 404 ? EXIT.notFound
          : err.status === 503 ? EXIT.unavailable
            : err.status >= 400 && err.status < 500 ? EXIT.usage
              : EXIT.error;
    return {
      code: err.code,
      exitCode,
      traceId: err.traceId,
      ...(missing?.length ? { missing } : {}),
      ...(upgrade?.command ? { fix: upgrade.command } : {}),
      ...(err.status === 429 ? { retryAfter: 3600 } : {}),
      ...(b.limit ? { details: { limit: b.limit } } : {}),
    };
  }
  if (err instanceof DeleganceError) {
    const base = { traceId: err.traceId ?? undefined };
    if (err instanceof AuthenticationError) return { ...base, code: 'auth_failed', exitCode: EXIT.auth, fix: `${cliInvocation()} login` };
    if (err instanceof ForbiddenError) return { ...base, code: 'forbidden', exitCode: EXIT.auth };
    if (err instanceof RateLimitError) return { ...base, code: 'rate_limited', exitCode: EXIT.rateLimited, retryAfter: err.retryAfter ?? undefined };
    if (err instanceof NotFoundError) return { ...base, code: 'not_found', exitCode: EXIT.notFound };
    if (err instanceof NotImplementedError || err.statusCode === 503) return { ...base, code: 'unavailable', exitCode: EXIT.unavailable };
    if (err.statusCode === 400 || err.statusCode === 422) return { ...base, code: 'invalid_request', exitCode: EXIT.usage };
    if (err.statusCode === 409) return { ...base, code: 'conflict', exitCode: EXIT.error };
    return { ...base, code: isUnexpectedError(err) ? 'unexpected' : 'api_error', exitCode: EXIT.error };
  }
  return { code: 'unexpected', exitCode: EXIT.error };
}

/**
 * Print an error with its hint, record the envelope error, and exit with its
 * class's code. Ctrl+C in a prompt exits 130 with no message.
 */
export function failWith(label: string, err: unknown): never {
  if (isPromptExit(err)) process.exit(130);
  if (err instanceof DeleganceError) noteTraceId(err.traceId);
  const { message, hint, support } = err instanceof KeylessApiError || err instanceof NonInteractiveError
    ? { message: err.message, hint: undefined, support: undefined }
    : describeApiError(err);
  const info2 = classifyError(err);
  recordError({ ...info2, message: `${label}: ${message}`, ...(hint ? { hint } : {}) });
  error(label, message);
  if (hint) info(hint);
  if (info2.fix) info(`Run: ${info2.fix}`);
  // A prompt with no terminal is missing input, like failUsage: no request went out, so no trace tail.
  if (!(err instanceof NonInteractiveError)) printErrorTail(err);
  // stderr, so a --json caller's stdout stays parseable.
  if (support) console.error(support);
  process.exit(info2.exitCode);
}

/** Bad or missing input: record it, print it, exit 2. `missing` names the flags. */
export function failUsage(message: string, missing: string[] = [], hint?: string): never {
  recordError({ code: missing.length ? 'missing_input' : 'invalid_input', message, missing, ...(hint ? { hint } : {}), exitCode: EXIT.usage });
  error(message);
  if (hint) info(hint);
  process.exit(EXIT.usage);
}

/** Headers every CLI-built client sends (a mutable copy of CLI_CLIENT_HEADERS). */
export function cliClientHeaders(): Record<string, string> {
  return { ...CLI_CLIENT_HEADERS };
}

/** Parse a positive integer flag (milliseconds, counts) or exit with a message. */
export function positiveInt(value: string, flag: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    recordError({ code: 'invalid_flag', message: `${flag} must be a positive whole number, got "${value}"`, missing: [flag], exitCode: EXIT.usage });
    error(`${flag} must be a positive whole number, got "${value}"`);
    process.exit(EXIT.usage);
  }
  return n;
}
