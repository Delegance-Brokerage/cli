/**
 * A local HTTP receiver for licensing webhooks, for the doctor self-check.
 *
 * It answers 2xx only to a delivery that verifies under EVERY key it holds,
 * the way a receiver should during a key rotation, and records each one.
 * Point a public https URL (a tunnel) at it and pass `asDoctorWebhook(url)`
 * to client.licensing.doctor().
 */

import { createServer, type Server } from 'http';
import { verifyWebhookSignature, WEBHOOK_SIGNATURE_HEADER } from './webhook-signature';
import type { DoctorReceivedWebhook, DoctorWebhookOptions } from '../modules/licensing-doctor';

const MAX_BODY = 1_000_000;

export interface WebhookReceiver {
  port: number;
  /** Every delivery that arrived, verified or not. */
  received(): DoctorReceivedWebhook[];
  setKeys(keys: string[]): void;
  /** The doctor's webhook option for this receiver at a public URL. */
  asDoctorWebhook(url: string): DoctorWebhookOptions;
  close(): Promise<void>;
}

/** True when the payload verifies under each key. No key means no delivery verifies. */
export function verifiesUnderAll(payload: string, header: string, keys: string[], nowSec?: number): boolean {
  return keys.length > 0 && keys.every((secret) => verifyWebhookSignature({ payload, header, secret, ...(nowSec ? { nowSec } : {}) }));
}

/**
 * The event id and type of a delivery body, or empty strings. Any JSON value
 * can arrive (null, a number, an array) from anyone who finds the tunnel, so
 * this never throws.
 */
export function parseEventShape(payload: string): { id: string; type: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { id: '', type: '' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { id: '', type: '' };
  const o = parsed as Record<string, unknown>;
  return { id: typeof o.id === 'string' ? o.id : '', type: typeof o.type === 'string' ? o.type : '' };
}

export function startWebhookReceiver(port: number, host = '127.0.0.1'): Promise<WebhookReceiver> {
  const got: DoctorReceivedWebhook[] = [];
  let keys: string[] = [];
  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on('end', () => {
      const payload = Buffer.concat(chunks).toString('utf8');
      const header = String(req.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()] ?? '');
      const body = parseEventShape(payload);
      const verified = size <= MAX_BODY && body.id !== '' && verifiesUnderAll(payload, header, keys);
      got.push({ eventId: body.id, type: body.type, verified });
      if (verified) res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      else res.writeHead(400).end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const bound = typeof addr === 'object' && addr ? addr.port : port;
      resolve({
        port: bound,
        received: () => [...got],
        setKeys: (k) => {
          keys = [...k];
        },
        asDoctorWebhook: (url) => ({
          url,
          onKeys: (k) => {
            keys = [...k];
          },
          received: () => [...got],
        }),
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}
