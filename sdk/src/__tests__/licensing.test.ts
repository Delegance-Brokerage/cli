import { createHmac } from 'crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LicensingModule, LICENSING_ATTESTATION_DETAIL_VERSION, LICENSING_STATEMENT_VERSION } from '../modules/licensing';
import { verifyWebhookSignature } from '../utils/webhook-signature';
import { DeleganceClient } from '../client';
import { HttpClient } from '../utils/http';
import { ValidationError, NotFoundError } from '../types';

const API_KEY = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const BASE = 'https://api.example.test';
const LICENSEE_ID = '11111111-1111-4111-8111-111111111111';
const RENEWAL_ID = '22222222-2222-4222-8222-222222222222';
const BATCH_ID = '33333333-3333-4333-8333-333333333333';
const WEBHOOK_ID = '44444444-4444-4444-8444-444444444444';

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

let sent: Sent[];
let reply: { status: number; json?: unknown; bytes?: Uint8Array; headers?: Record<string, string> };

function fakeResponse(): Response {
  const { status } = reply;
  const headers = new Headers(reply.headers ?? {});
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    json: async () => {
      if (reply.json === undefined) throw new Error('no json');
      return reply.json;
    },
    arrayBuffer: async () => {
      const b = reply.bytes ?? new Uint8Array();
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
  } as unknown as Response;
}

function licensing(): LicensingModule {
  return new LicensingModule(new HttpClient({ apiKey: API_KEY, baseUrl: BASE, retries: 0 }));
}

function last(): Sent {
  return sent[sent.length - 1];
}

function path(s: Sent): string {
  return s.url.slice(BASE.length);
}

beforeEach(() => {
  sent = [];
  reply = { status: 200, json: { success: true, data: {}, traceId: 't-1' } };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    sent.push({
      url,
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    return fakeResponse();
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('client wiring', () => {
  it('exposes client.licensing', () => {
    const client = new DeleganceClient({ apiKey: API_KEY, baseUrl: BASE });
    expect(client.licensing).toBeInstanceOf(LicensingModule);
  });

  it('carries the server statement version', () => {
    expect(LICENSING_STATEMENT_VERSION).toBe('2026-11-05.v1');
  });

  it('carries the server attestation detail version', () => {
    expect(LICENSING_ATTESTATION_DETAIL_VERSION).toBe('2026-11-10.v1');
  });
});

describe('licensees', () => {
  it('createLicensee POSTs one licensee with an Idempotency-Key and returns the row', async () => {
    reply = { status: 201, json: { success: true, data: { id: LICENSEE_ID, npn: '1234567' }, traceId: 't' } };
    const row = await licensing().createLicensee({ licenseeType: 'individual', npn: '1234567', mode: 'sandbox' });
    expect(row).toEqual({ id: LICENSEE_ID, npn: '1234567' });
    expect(last().method).toBe('POST');
    expect(path(last())).toBe('/api/v1/licensing/licensees');
    expect(last().body).toEqual({ licenseeType: 'individual', npn: '1234567', mode: 'sandbox' });
    expect(last().headers['Idempotency-Key']).toMatch(/[0-9a-f-]{36}/);
  });

  it('sendIdentityLink POSTs an empty body to the identity-link route and returns where it went', async () => {
    const sent = { sentAt: '2026-11-10T12:00:00Z', expiresAt: '2026-11-13T12:00:00Z', emailHint: 'p***@example.com' };
    reply = { status: 201, json: { success: true, data: sent, traceId: 't' } };
    expect(await licensing().sendIdentityLink(LICENSEE_ID)).toEqual(sent);
    expect(last().method).toBe('POST');
    expect(path(last())).toBe(`/api/v1/licensing/licensees/${LICENSEE_ID}/identity-link`);
    expect(last().body).toEqual({});
    expect(last().headers['Idempotency-Key']).toMatch(/[0-9a-f-]{36}/);
  });

  it('sendSubmitterLink POSTs only the recipient to the submitter-link route', async () => {
    const sent = { sentAt: '2026-11-12T12:00:00Z', expiresAt: '2026-11-15T12:00:00Z', emailHint: 'o***@example.com' };
    reply = { status: 201, json: { success: true, data: sent, traceId: 't' } };
    expect(await licensing().sendSubmitterLink({ recipientEmail: 'ops@example.com' })).toEqual(sent);
    expect(last().method).toBe('POST');
    expect(path(last())).toBe('/api/v1/licensing/submitter-link');
    expect(last().body).toEqual({ recipientEmail: 'ops@example.com' });
    expect(last().headers['Idempotency-Key']).toMatch(/[0-9a-f-]{36}/);
    await licensing().sendSubmitterLink();
    expect(last().body).toEqual({});
  });

  it('uses a caller-supplied idempotency key', async () => {
    await licensing().createLicensee({ licenseeType: 'business', npn: '1' }, { idempotencyKey: 'my-key-1' });
    expect(last().headers['Idempotency-Key']).toBe('my-key-1');
  });

  it('createLicensees sends the bulk shape with onConflict and returns per-row results', async () => {
    const data = { results: [{ index: 0, id: LICENSEE_ID, action: 'created' }], created: 1, updated: 0, failed: 0 };
    reply = { status: 200, json: { success: true, data, traceId: 't' } };
    const out = await licensing().createLicensees([{ licenseeType: 'individual', npn: '1' }], { onConflict: 'update' });
    expect(out).toEqual(data);
    expect(last().body).toEqual({ licensees: [{ licenseeType: 'individual', npn: '1' }], onConflict: 'update' });
  });

  it('createLicensees refuses an empty list or more than 500 rows without a request', async () => {
    await expect(licensing().createLicensees([])).rejects.toBeInstanceOf(ValidationError);
    const many = Array.from({ length: 501 }, () => ({ licenseeType: 'individual' as const, npn: '1' }));
    await expect(licensing().createLicensees(many)).rejects.toBeInstanceOf(ValidationError);
    expect(sent).toHaveLength(0);
  });

  it('listLicensees passes filters and paging and returns the page', async () => {
    reply = { status: 200, json: { success: true, data: [{ id: LICENSEE_ID }], hasMore: true, nextCursor: 'c2', traceId: 't' } };
    const page = await licensing().listLicensees({ mode: 'live', externalRef: 'crm 7', limit: 10, cursor: 'c1' });
    expect(page).toEqual({ data: [{ id: LICENSEE_ID }], hasMore: true, nextCursor: 'c2' });
    expect(last().method).toBe('GET');
    expect(path(last())).toBe('/api/v1/licensing/licensees?mode=live&externalRef=crm+7&limit=10&cursor=c1');
  });

  it('listLicensees with no options has no query string', async () => {
    reply = { status: 200, json: { success: true, data: [], hasMore: false, nextCursor: null, traceId: 't' } };
    await licensing().listLicensees();
    expect(path(last())).toBe('/api/v1/licensing/licensees');
  });

  it('getLicensee, updateLicensee, deleteLicensee and readiness hit the id routes', async () => {
    const l = licensing();
    await l.getLicensee(LICENSEE_ID);
    expect([last().method, path(last())]).toEqual(['GET', `/api/v1/licensing/licensees/${LICENSEE_ID}`]);

    await l.updateLicensee(LICENSEE_ID, { contactEmail: 'pat@example.com' });
    expect([last().method, path(last())]).toEqual(['PATCH', `/api/v1/licensing/licensees/${LICENSEE_ID}`]);
    expect(last().body).toEqual({ contactEmail: 'pat@example.com' });
    expect(last().headers['Idempotency-Key']).toBeTruthy();

    reply = { status: 200, json: { success: true, data: { id: LICENSEE_ID, deleted: true }, traceId: 't' } };
    expect(await l.deleteLicensee(LICENSEE_ID)).toEqual({ id: LICENSEE_ID, deleted: true });
    expect([last().method, path(last())]).toEqual(['DELETE', `/api/v1/licensing/licensees/${LICENSEE_ID}`]);
    expect(last().headers['Idempotency-Key']).toBeTruthy();

    reply = { status: 200, json: { success: true, data: { licenseeId: LICENSEE_ID, ready: false, mode: 'sandbox', blockers: [] }, traceId: 't' } };
    const r = await l.readiness(LICENSEE_ID);
    expect(r.ready).toBe(false);
    expect([last().method, path(last())]).toEqual(['GET', `/api/v1/licensing/licensees/${LICENSEE_ID}/readiness`]);
  });

  it('getPdbLicenses reads and refreshPdb posts the producer PDB route', async () => {
    const l = licensing();
    reply = { status: 200, json: { success: true, data: { npn: '21282686', source: 'nipr_pdb_report', asOf: null, report: null, refresh: null, licenses: [] }, traceId: 't' } };
    expect((await l.getPdbLicenses('21282686')).npn).toBe('21282686');
    expect([last().method, path(last())]).toEqual(['GET', '/api/v1/licensing/producers/21282686/pdb-licenses']);

    reply = { status: 202, json: { success: true, data: { npn: '21282686', refreshRequested: true, requestId: '21282686-2026-12-20', reportAsOf: '2026-11-01' }, traceId: 't' } };
    expect((await l.refreshPdb('21282686')).refreshRequested).toBe(true);
    expect([last().method, path(last())]).toEqual(['POST', '/api/v1/licensing/producers/21282686/pdb-licenses']);
    await expect(l.getPdbLicenses('')).rejects.toBeInstanceOf(ValidationError);
  });

  it('encodes ids and refuses ".", ".." and empty ids without a request', async () => {
    await licensing().getLicensee('a/b?c');
    expect(path(last())).toBe('/api/v1/licensing/licensees/a%2Fb%3Fc');
    sent = [];
    for (const bad of ['', '.', '..']) {
      await expect(licensing().getLicensee(bad)).rejects.toBeInstanceOf(ValidationError);
      await expect(licensing().getRenewal(bad)).rejects.toBeInstanceOf(ValidationError);
      await expect(licensing().getReceiptPdf(bad)).rejects.toBeInstanceOf(ValidationError);
      await expect(licensing().deleteWebhook(bad)).rejects.toBeInstanceOf(ValidationError);
    }
    expect(sent).toHaveLength(0);
  });

  it('surfaces a 404 as NotFoundError', async () => {
    reply = { status: 404, json: { error: 'Not Found', message: 'Licensee not found.', traceId: 't' } };
    await expect(licensing().getLicensee(LICENSEE_ID)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('renewals', () => {
  const authorization = {
    authorizedByName: 'Pat Example',
    authorizedByEmail: 'pat@example.com',
    feeCapCents: 50_000,
    statementVersion: LICENSING_STATEMENT_VERSION,
  };

  it('queueRenewals POSTs the batch with an Idempotency-Key', async () => {
    reply = { status: 201, json: { success: true, data: { batchId: BATCH_ID, renewals: [] }, traceId: 't' } };
    const out = await licensing().queueRenewals({
      mode: 'sandbox',
      licenseeIds: [LICENSEE_ID],
      authorization,
      sandbox: { scenario: 'complete' },
    });
    expect(out).toEqual({ batchId: BATCH_ID, renewals: [] });
    expect([last().method, path(last())]).toEqual(['POST', '/api/v1/licensing/renewals']);
    expect(last().body).toEqual({ mode: 'sandbox', licenseeIds: [LICENSEE_ID], authorization, sandbox: { scenario: 'complete' } });
    expect(last().headers['Idempotency-Key']).toBeTruthy();
  });

  it('listRenewals, getRenewal and getBatch hit their routes', async () => {
    const l = licensing();
    reply = { status: 200, json: { success: true, data: [], hasMore: false, nextCursor: null, traceId: 't' } };
    await l.listRenewals({ status: 'needs_input', batchId: BATCH_ID });
    expect(path(last())).toBe(`/api/v1/licensing/renewals?status=needs_input&batchId=${BATCH_ID}`);
    reply = { status: 200, json: { success: true, data: { id: RENEWAL_ID }, traceId: 't' } };
    expect(await l.getRenewal(RENEWAL_ID)).toEqual({ id: RENEWAL_ID });
    expect(path(last())).toBe(`/api/v1/licensing/renewals/${RENEWAL_ID}`);
    await l.getBatch(BATCH_ID);
    expect(path(last())).toBe(`/api/v1/licensing/batches/${BATCH_ID}`);
  });

  it('approveFee and cancelRenewal POST with idempotency keys', async () => {
    const l = licensing();
    await l.approveFee(RENEWAL_ID, 60_000);
    expect([last().method, path(last())]).toEqual(['POST', `/api/v1/licensing/renewals/${RENEWAL_ID}/approve-fee`]);
    expect(last().body).toEqual({ feeCapCents: 60_000 });
    expect(last().headers['Idempotency-Key']).toBeTruthy();
    await l.cancelRenewal(RENEWAL_ID);
    expect([last().method, path(last())]).toEqual(['POST', `/api/v1/licensing/renewals/${RENEWAL_ID}/cancel`]);
    expect(last().headers['Idempotency-Key']).toBeTruthy();
  });

  it('approveFee refuses a cap that is not a positive whole number of cents', async () => {
    await expect(licensing().approveFee(RENEWAL_ID, 0)).rejects.toBeInstanceOf(ValidationError);
    await expect(licensing().approveFee(RENEWAL_ID, 12.5)).rejects.toBeInstanceOf(ValidationError);
    expect(sent).toHaveLength(0);
  });
});

describe('receipts', () => {
  it('listReceipts filters by mode', async () => {
    reply = { status: 200, json: { success: true, data: [], hasMore: false, nextCursor: null, traceId: 't' } };
    await licensing().listReceipts({ mode: 'sandbox' });
    expect(path(last())).toBe('/api/v1/licensing/receipts?mode=sandbox');
  });

  it('getReceiptPdf returns the raw bytes', async () => {
    const pdf = new TextEncoder().encode('%PDF-1.7 fake');
    reply = { status: 200, bytes: pdf, headers: { 'Content-Type': 'application/pdf' } };
    const bytes = await licensing().getReceiptPdf(RENEWAL_ID);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(bytes)).toBe('%PDF-1.7 fake');
    expect([last().method, path(last())]).toEqual(['GET', `/api/v1/licensing/renewals/${RENEWAL_ID}/receipt`]);
    expect(last().headers.Accept).toBe('application/pdf');
  });

  it('getReceiptPdf turns a JSON error into the matching SDK error', async () => {
    reply = { status: 404, json: { error: 'Not Found', message: 'Receipt not found.', traceId: 't-9' } };
    await expect(licensing().getReceiptPdf(RENEWAL_ID)).rejects.toMatchObject({ statusCode: 404, traceId: 't-9' });
  });
});

describe('webhooks and events', () => {
  it('createWebhook POSTs url and events and returns the signing key', async () => {
    reply = { status: 201, json: { success: true, data: { id: WEBHOOK_ID, signingKey: 'whsec_xxxxxxxx' }, traceId: 't' } };
    const out = await licensing().createWebhook({ url: 'https://hooks.example.com/dlg', events: ['renewal.completed'] });
    expect(out.signingKey).toBe('whsec_xxxxxxxx');
    expect([last().method, path(last())]).toEqual(['POST', '/api/v1/licensing/webhooks']);
    expect(last().body).toEqual({ url: 'https://hooks.example.com/dlg', events: ['renewal.completed'] });
    expect(last().headers['Idempotency-Key']).toBeTruthy();
  });

  it('listWebhooks, deleteWebhook, rotateWebhook and listDeliveries hit their routes', async () => {
    const l = licensing();
    reply = { status: 200, json: { success: true, data: [], hasMore: false, nextCursor: null, traceId: 't' } };
    await l.listWebhooks({ limit: 5 });
    expect(path(last())).toBe('/api/v1/licensing/webhooks?limit=5');
    await l.listDeliveries(WEBHOOK_ID, { cursor: 'c' });
    expect(path(last())).toBe(`/api/v1/licensing/webhooks/${WEBHOOK_ID}/deliveries?cursor=c`);
    reply = { status: 200, json: { success: true, data: { id: WEBHOOK_ID, deleted: true }, traceId: 't' } };
    await l.deleteWebhook(WEBHOOK_ID);
    expect([last().method, path(last())]).toEqual(['DELETE', `/api/v1/licensing/webhooks/${WEBHOOK_ID}`]);
    expect(last().headers['Idempotency-Key']).toBeTruthy();
    await l.rotateWebhook(WEBHOOK_ID);
    expect([last().method, path(last())]).toEqual(['POST', `/api/v1/licensing/webhooks/${WEBHOOK_ID}/rotate`]);
    expect(last().headers['Idempotency-Key']).toBeTruthy();
  });

  it('listEvents passes after and limit and returns data with nextAfter', async () => {
    reply = { status: 200, json: { success: true, data: [{ id: 'e', seq: 8 }], nextAfter: 8, traceId: 't' } };
    const page = await licensing().listEvents({ after: 7, limit: 50 });
    expect(page).toEqual({ data: [{ id: 'e', seq: 8 }], nextAfter: 8 });
    expect(path(last())).toBe('/api/v1/licensing/events?after=7&limit=50');
  });

  it('listAudit passes after and limit and returns data with nextAfter', async () => {
    reply = { status: 200, json: { success: true, data: [{ id: 'e', seq: 3, type: 'licensee.updated' }], nextAfter: 3, traceId: 't' } };
    const page = await licensing().listAudit({ after: 2, limit: 20 });
    expect(page).toEqual({ data: [{ id: 'e', seq: 3, type: 'licensee.updated' }], nextAfter: 3 });
    expect(path(last())).toBe('/api/v1/licensing/audit?after=2&limit=20');
  });

  it('listAttestationVersions pages a licensee history and refuses a bad id without a request', async () => {
    reply = { status: 200, json: { success: true, data: [{ version: 2 }], hasMore: false, nextCursor: null, traceId: 't' } };
    const page = await licensing().listAttestationVersions(LICENSEE_ID, { limit: 10 });
    expect(page.data).toEqual([{ version: 2 }]);
    expect(path(last())).toBe(`/api/v1/licensing/licensees/${LICENSEE_ID}/attestations?limit=10`);
    const before = sent.length;
    await expect(licensing().listAttestationVersions('..')).rejects.toBeInstanceOf(ValidationError);
    expect(sent.length).toBe(before);
  });
});

describe('verifyWebhookSignature', () => {
  const secret = 'whsec_test_xxxxxxxxxxxxxxxx';
  const oldSecret = 'whsec_old_xxxxxxxxxxxxxxxx';
  const payload = '{"id":"evt_1","type":"renewal.completed"}';
  const t = 1_800_000_000;
  const sign = (key: string, ts: number, body: string) => createHmac('sha256', key).update(`${ts}.${body}`).digest('hex');

  it('accepts a good signature', () => {
    const header = `t=${t},v1=${sign(secret, t, payload)}`;
    expect(verifyWebhookSignature({ payload, header, secret, nowSec: t + 10 })).toBe(true);
  });

  it('rejects a stale or future timestamp', () => {
    const header = `t=${t},v1=${sign(secret, t, payload)}`;
    expect(verifyWebhookSignature({ payload, header, secret, nowSec: t + 301 })).toBe(false);
    expect(verifyWebhookSignature({ payload, header, secret, nowSec: t - 301 })).toBe(false);
    expect(verifyWebhookSignature({ payload, header, secret, nowSec: t + 301, toleranceSec: 600 })).toBe(true);
  });

  it('rejects a tampered body, a wrong secret or a shifted timestamp', () => {
    const header = `t=${t},v1=${sign(secret, t, payload)}`;
    expect(verifyWebhookSignature({ payload: payload.replace('completed', 'failed'), header, secret, nowSec: t })).toBe(false);
    expect(verifyWebhookSignature({ payload, header, secret: 'whsec_other', nowSec: t })).toBe(false);
    const shifted = `t=${t + 1},v1=${sign(secret, t, payload)}`;
    expect(verifyWebhookSignature({ payload, header: shifted, secret, nowSec: t })).toBe(false);
  });

  it('accepts either v1 during a key rotation', () => {
    const header = `t=${t},v1=${sign(secret, t, payload)},v1=${sign(oldSecret, t, payload)}`;
    expect(verifyWebhookSignature({ payload, header, secret, nowSec: t })).toBe(true);
    expect(verifyWebhookSignature({ payload, header, secret: oldSecret, nowSec: t })).toBe(true);
    expect(verifyWebhookSignature({ payload, header, secret: 'whsec_neither', nowSec: t })).toBe(false);
  });

  it('rejects malformed headers', () => {
    const v = sign(secret, t, payload);
    for (const header of ['', 'garbage', `v1=${v}`, `t=${t}`, `t=abc,v1=${v}`, `t=${t},v1=zz`, `t=${t},t=${t},v1=${v}`]) {
      expect(verifyWebhookSignature({ payload, header, secret, nowSec: t })).toBe(false);
    }
    expect(verifyWebhookSignature({ payload, header: undefined as unknown as string, secret, nowSec: t })).toBe(false);
  });

  it('defaults the clock to now', () => {
    const now = Math.floor(Date.now() / 1000);
    const header = `t=${now},v1=${sign(secret, now, payload)}`;
    expect(verifyWebhookSignature({ payload, header, secret })).toBe(true);
  });
});
