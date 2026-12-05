/**
 * Calls to the keyless quote tier (/api/v1/keyless/*): appetite, indicative
 * quotes, the needs list, real instant carrier quotes and quote documents,
 * all with NO API key. Each call carries the anonymous install id, which the
 * server rate-limits by. Plain fetch, so the CLI needs no newer SDK.
 */

import * as fs from 'fs';
import * as path from 'path';
import { getBaseUrl } from './config';
import { cliHeaders } from '../version';
import { getInstallId } from './install-id';
import { KEYLESS_UPLOAD_MAX_BYTES } from '../access-tiers';

export class KeylessApiError extends Error {
  readonly status: number;

  readonly code: string;

  readonly body: Record<string, unknown>;

  readonly traceId?: string;

  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.message === 'string' ? body.message : `Keyless request failed (${status})`);
    this.name = 'KeylessApiError';
    this.status = status;
    this.code = typeof body.code === 'string' ? body.code : 'error';
    this.body = body;
    this.traceId = typeof body.traceId === 'string' ? body.traceId : undefined;
  }
}

function headersOrThrow(): Record<string, string> {
  const headers = cliHeaders();
  if (!getInstallId()) {
    throw new KeylessApiError(400, {
      code: 'install_id_required',
      message: 'Keyless quoting needs this machine\'s anonymous install id, and none is available (DELEGANCE_NO_INSTALL_ID is set or ~/.delegance is not writable). Set DELEGANCE_API_KEY to quote with a key instead.',
    });
  }
  return headers;
}

async function parse<T>(res: Response): Promise<T> {
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // a non-JSON body is an error below
  }
  if (!res.ok) throw new KeylessApiError(res.status, body);
  return (body.data ?? body) as T;
}

export async function keylessPost<T>(route: string, body: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
  const headers = headersOrThrow();
  const res = await fetch(`${getBaseUrl()}/api/v1/keyless/${route}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
  });
  return parse<T>(res);
}

export interface KeylessUploadResult {
  documentId: string;
  fileName: string;
  documentType: string;
  limitPerQuote: number;
}

export async function keylessUpload(filePath: string, quoteToken: string, quoteId: string, documentType?: string): Promise<KeylessUploadResult> {
  const headers = headersOrThrow();
  // Refuse before reading: the server caps a keyless file at 10 MB anyway.
  if (fs.statSync(filePath).size > KEYLESS_UPLOAD_MAX_BYTES) {
    throw new KeylessApiError(413, { code: 'keyless_upload_too_large', message: `${path.basename(filePath)} is over the 10 MB keyless limit.` });
  }
  const form = new FormData();
  form.append('quoteToken', quoteToken);
  form.append('quoteId', quoteId);
  if (documentType) form.append('documentType', documentType);
  form.append('file', new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
  const res = await fetch(`${getBaseUrl()}/api/v1/keyless/documents`, {
    method: 'POST',
    headers,
    body: form,
    signal: AbortSignal.timeout(120_000),
  });
  return parse<KeylessUploadResult>(res);
}
