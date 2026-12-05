/**
 * A saved API key the server refuses (expired, revoked, or not a key it
 * knows) must not block a command that needs no key. Quote-tier commands
 * (`appetite match`, `quote start`) try the key first, because a keyed quote
 * lands on the account, and on a 401 they run keyless instead. `appetite
 * match` also runs keyless on a 403 or 404 from the partner match, which needs
 * a scope most keys lack and is off on some servers. The caller hears once per
 * run why the key was not used, on stderr and in the JSON envelope's `notices`.
 *
 * A servicing command (policies, COIs, documents) has no keyless path, so a
 * 401 there still fails with auth_failed and the login fix.
 */

import { AuthenticationError } from '@delegance/sdk';
import { warn } from './output';
import { noteNotice } from './envelope';
import { cliInvocation } from './invocation';

let told = false;

function statusOf(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { statusCode?: unknown }).statusCode : undefined;
}

/** True when the server refused the API key itself (HTTP 401). */
export function isRejectedKeyError(err: unknown): boolean {
  return err instanceof AuthenticationError || statusOf(err) === 401;
}

/**
 * True when the keyed partner appetite match will not serve this key: the key
 * lacks the `appetite:read` scope (403) or the server has the partner API off
 * (404). Only `appetite match` reads this; the keyless verdict answers instead.
 */
export function isPartnerMatchUnavailable(err: unknown): boolean {
  const status = statusOf(err);
  return status === 403 || status === 404;
}

/** The server's 401 `reason` (app/api/v1/middleware.ts) to the notice's opening words. */
const REJECTION_LEADS: Readonly<Record<string, string>> = {
  key_expired: 'The saved API key expired',
  key_membership_revoked: 'The saved API key was revoked',
};

/** The one-line notice for a refused key, worded from the server's reason. Exported for tests. */
export function rejectedKeyNotice(err: unknown): string {
  const reason = typeof err === 'object' && err !== null ? (err as { reason?: unknown }).reason : undefined;
  const what = REJECTION_LEADS[String(reason)] ?? 'The saved API key was not accepted';
  return `${what}, so this ran without it (quotes need no key). Run "${cliInvocation()} auth login" to sign in again.`;
}

function noteKeylessFallback(line: string): void {
  if (told) return;
  told = true;
  warn(line);
  noteNotice(line);
}

/** Say once per run that the saved key was refused and the command ran keyless. */
export function noteRejectedKeyFallback(err: unknown): void {
  noteKeylessFallback(rejectedKeyNotice(err));
}

/** Say once per run that the key cannot run the partner match, so the keyless tier answered. */
export function notePartnerMatchUnavailable(err: unknown): void {
  noteKeylessFallback(`The saved API key cannot run the partner appetite match here (HTTP ${String(statusOf(err))}), so this answered from the keyless tier.`);
}

/** Test seam. */
export function resetRejectedKeyNotice(): void {
  told = false;
}
