/**
 * Is the server's keyless quote tier on? The key-required refusal says
 * "Quotes are free and need no key" only when this answers true, so a CLI
 * pointed at a server with the tier off never promises free quotes.
 *
 * One GET to /api/v1/keyless/status per process, 1.5 s at most. Any failure
 * (offline, timeout, a non-200, an unreadable body) counts as off: the line is
 * never shown on a guess. Spec: 2026-11-10-cli-one-step-login-design.md D5.
 */

import { getBaseUrl } from './config';
import { cliHeaders } from '../version';

export const KEYLESS_STATUS_TIMEOUT_MS = 1500;

let cached: boolean | undefined;
let pending: Promise<boolean> | undefined;

async function probe(): Promise<boolean> {
  try {
    const res = await fetch(`${getBaseUrl()}/api/v1/keyless/status`, {
      headers: cliHeaders(),
      signal: AbortSignal.timeout(KEYLESS_STATUS_TIMEOUT_MS),
    });
    if (res.status !== 200) return false;
    const body = (await res.json()) as { data?: { enabled?: unknown } } | null;
    return body?.data?.enabled === true;
  } catch {
    return false;
  }
}

/** Ask the server once per process; later calls reuse the answer. */
export function keylessTierEnabled(): Promise<boolean> {
  if (cached !== undefined) return Promise.resolve(cached);
  if (!pending) {
    pending = probe().then((enabled) => {
      cached = enabled;
      return enabled;
    });
  }
  return pending;
}

/** The answer the probe already got. False when nobody asked yet. */
export function cachedKeylessTierEnabled(): boolean {
  return cached === true;
}

/** Tests only: forget the answer. */
export function resetKeylessStatusCache(): void {
  cached = undefined;
  pending = undefined;
}
