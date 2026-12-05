/**
 * Verify a licensing webhook from Delegance.
 *
 *   Delegance-Signature: t=<unix seconds>,v1=<hex>[,v1=<hex>]
 *   v1 = hex HMAC-SHA256(signing key, "<t>.<raw body>")
 *
 * The HMAC key is the whole signing key string (`whsec_...`) as UTF-8.
 * During a key rotation the header carries one v1 per valid key, so a
 * receiver holding either key verifies. A `t` more than `toleranceSec`
 * (default 300) away from the receiver's clock is refused, which stops a
 * captured delivery from being replayed later.
 */

import { createHmac, timingSafeEqual } from 'crypto';

export const WEBHOOK_SIGNATURE_HEADER = 'Delegance-Signature';
export const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;

const HEX_SHA256 = /^[0-9a-f]{64}$/;
const DIGITS = /^\d{1,12}$/;

export interface VerifyWebhookSignatureInput {
  /** The raw request body exactly as received, before any JSON parse. */
  payload: string;
  /** The Delegance-Signature header value. */
  header: string;
  /** The endpoint's signing key, `whsec_...`. */
  secret: string;
  /** Allowed clock distance in seconds. Default 300. */
  toleranceSec?: number;
  /** The receiver's clock in unix seconds. Default now. */
  nowSec?: number;
}

function parseHeader(header: string): { t: number; v1: string[] } | null {
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't') {
      if (t !== null || !DIGITS.test(v)) return null;
      t = Number(v);
    } else if (k === 'v1') {
      if (!HEX_SHA256.test(v)) return null;
      v1.push(v);
    }
  }
  if (t === null || v1.length === 0) return null;
  return { t, v1 };
}

/**
 * True when one v1 in the header matches the payload under `secret` and the
 * timestamp is within tolerance. Compares in constant time.
 *
 * @example
 * ```typescript
 * const ok = verifyWebhookSignature({
 *   payload: rawBody,
 *   header: req.headers['delegance-signature'],
 *   secret: process.env.DELEGANCE_WEBHOOK_SECRET,
 * });
 * if (!ok) return res.status(400).end();
 * ```
 */
export function verifyWebhookSignature(input: VerifyWebhookSignatureInput): boolean {
  const { payload, header, secret } = input;
  if (typeof header !== 'string' || typeof payload !== 'string' || typeof secret !== 'string' || secret === '') {
    return false;
  }
  const parsed = parseHeader(header);
  if (!parsed) return false;

  const tolerance = input.toleranceSec ?? DEFAULT_WEBHOOK_TOLERANCE_SEC;
  const now = input.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.t) > tolerance) return false;

  const expected = createHmac('sha256', secret).update(`${parsed.t}.${payload}`, 'utf8').digest();
  let match = false;
  for (const candidate of parsed.v1) {
    const got = Buffer.from(candidate, 'hex');
    // The parser admits only 64 hex chars, so every candidate is 32 bytes.
    if (got.length === expected.length && timingSafeEqual(got, expected)) match = true;
  }
  return match;
}
