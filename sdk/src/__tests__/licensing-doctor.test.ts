import { createHmac } from 'crypto';
import { describe, it, expect } from 'vitest';
import { startWebhookReceiver } from '../utils/webhook-receiver';
import { runLicensingDoctor, checkFeedOrder, DOCTOR_CHECKS } from '../modules/licensing-doctor';
import type { LicensingEvent, Renewal } from '../modules/licensing';
import { DeleganceError, NotFoundError } from '../types';

type Call = { method: string; args: unknown[] };

/**
 * An in-memory licensing API: just enough of the server's behavior for the
 * doctor's checks (sandbox outcomes by NPN ending, row errors on a duplicate
 * NPN, a 400 on a bad NPN or over 500 rows, idempotency replay and reuse).
 */
function fakeApi(
  over: {
    refuseReportOff?: boolean;
    registered?: { events: string[]; skipType?: string };
    /** Rows of other traffic, newest first, ahead of this run's in every delivery log. */
    noise?: number;
    /** The test webhook never takes the first renewal.queued (another licensee's still arrives). */
    dropFirstQueued?: boolean;
    /** An Idempotency-Key replay makes a new licensee instead of returning the first. */
    brokenReplay?: boolean;
    /** listEvents throws until the batch is queued. */
    feedHeadFails?: boolean;
    /** Rows the feed hides (seq advances, data omits them): before the run, and when the batch queues. */
    hiddenRows?: { atStart?: number; onQueue?: number };
    /** The negative checks regress: a letter NPN and an over-limit bulk write both create licensees. */
    acceptBadWrites?: boolean;
  } = {}
) {
  const calls: Call[] = [];
  const licensees = new Map<string, { npn: string; type: string; deleted?: boolean }>();
  const renewals = new Map<string, Renewal & { scenario: string; reads: number }>();
  const events: LicensingEvent[] = [];
  const idem = new Map<string, { body: string; id: string }>();
  let n = 0;
  let seq = 0;
  let batchId = '';
  let queued: any = null;
  const id = (p: string) => `${p}-${(n += 1)}`;
  const hidden: number[] = [];
  const hide = (count = 0) => {
    for (let i = 0; i < count; i += 1) hidden.push((seq += 1));
  };
  hide(over.hiddenRows?.atStart);
  const emit = (type: any, r?: Renewal) => events.push({ id: id('ev'), seq: (seq += 1), type, createdAt: '', mode: 'sandbox', data: r ? { renewal: { ...r } } : { batch: { id: batchId } as any } });
  const rec = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const badReq = (msg: string) => Object.assign(new DeleganceError(msg, 400, 'trace-1'), { reason: 'invalid' });

  const lic: any = {
    listLicensees: async (o: unknown) => (rec('listLicensees', o), { data: [], hasMore: false, nextCursor: null }),
    listWebhooks: async () => (
      rec('listWebhooks'),
      {
        data: over.registered ? [{ id: 'hook-1', isActive: true, consecutiveFailures: 0, events: over.registered.events }] : [],
        hasMore: false,
        nextCursor: null,
      }
    ),
    // The registered endpoint takes every event its filter names, except `skipType`, which never arrives.
    listDeliveries: async (hookId: string, o: { limit?: number; cursor?: string } = {}) => {
      rec('listDeliveries', hookId);
      const firstQueued = events.find((e) => e.type === 'renewal.queued')?.id;
      const real =
        hookId === 'hook-1'
          ? events.filter((e) => (over.registered!.events.length === 0 || over.registered!.events.includes(e.type)) && e.type !== over.registered!.skipType)
          : events.filter((e) => !(over.dropFirstQueued && e.id === firstQueued));
      const noise = Array.from({ length: over.noise ?? 0 }, (_, i) => ({ id: `d-noise-${i}`, eventId: `ev-other-${i}`, eventType: 'renewal.queued', status: 'delivered', lastError: null }));
      const rows = [...noise, ...real.map((e) => ({ id: `d-${e.id}`, eventId: e.id, eventType: e.type, status: 'delivered', lastError: null }))];
      const start = o.cursor ? Number(o.cursor) : 0;
      const limit = o.limit ?? 100;
      const end = start + limit;
      return { data: rows.slice(start, end), hasMore: end < rows.length, nextCursor: end < rows.length ? String(end) : null };
    },
    createWebhook: async (o: any) => (rec('createWebhook', o), { id: 'whk-test', signingKey: 'whsec_1' }),
    rotateWebhook: async (w: string) => (rec('rotateWebhook', w), { signingKey: 'whsec_2', previousKeyValidUntil: new Date(4_000_000_000_000).toISOString() }),
    allEvents: () => events,
    createLicensees: async (rows: any[]) => {
      rec('createLicensees', rows);
      const results = rows.map((r, index) => {
        if ([...licensees.values()].some((l) => l.npn === r.npn && !l.deleted)) return { index, errors: [{ field: 'npn', code: 'duplicate_npn', message: '' }] };
        const lid = id('lic');
        licensees.set(lid, { npn: r.npn, type: r.licenseeType });
        return { index, id: lid, action: 'created' };
      });
      return { results, created: results.filter((r: any) => r.id).length, updated: 0, failed: results.filter((r: any) => r.errors).length };
    },
    createLicensee: async (row: any, o: any = {}) => {
      rec('createLicensee', row, o);
      if (!over.acceptBadWrites && !/^\d{1,10}$/.test(row.npn)) throw badReq('The NPN is 1 to 10 digits.');
      const body = JSON.stringify(row);
      if (o.idempotencyKey && idem.has(o.idempotencyKey) && !over.brokenReplay) {
        const prior = idem.get(o.idempotencyKey)!;
        if (prior.body !== body) throw Object.assign(new DeleganceError('reused', 422, 't'), { reason: 'idempotency_conflict' });
        return { id: prior.id };
      }
      const lid = id('lic');
      licensees.set(lid, { npn: row.npn, type: row.licenseeType });
      if (o.idempotencyKey) idem.set(o.idempotencyKey, { body, id: lid });
      return { id: lid };
    },
    getLicensee: async (lid: string) => {
      rec('getLicensee', lid);
      if (!licensees.has(lid)) throw new NotFoundError('not found', 't');
      return { id: lid };
    },
    readiness: async (lid: string) => {
      rec('readiness', lid);
      const l: any = licensees.get(lid);
      if (l.attested) return { licenseeId: lid, ready: true, mode: 'sandbox', blockers: [] };
      const fields = l.type === 'business' ? ['attestation', 'designatedProducer'] : l.npn.endsWith('9') ? ['attestation', 'communicationsConsent'] : ['attestation', 'consent', 'biographic.usCitizen'];
      return { licenseeId: lid, ready: false, mode: 'sandbox', blockers: fields.map((f) => ({ field: f, code: 'missing_field', message: '' })) };
    },
    updateLicensee: async (lid: string, patch: any) => {
      rec('updateLicensee', lid, patch);
      (licensees.get(lid) as any).attested = !!patch.attestation;
      return { id: lid };
    },
    listEvents: async (o: any) => {
      rec('listEvents', o);
      if (over.feedHeadFails && !queued) throw Object.assign(new DeleganceError('busy', 503, 't'), { reason: 'unavailable' });
      // Like the server: page over every row, then drop the hidden ones, so a page can be empty while nextAfter moves.
      const after = o.after ?? 0;
      const rows = [...events.map((e) => e.seq), ...hidden].filter((s) => s > after).sort((a, b) => a - b).slice(0, o.limit ?? 500);
      const data = events.filter((e) => rows.includes(e.seq)).sort((a, b) => a.seq - b.seq);
      return { data, nextAfter: rows.length ? rows[rows.length - 1] : after };
    },
    queueRenewals: async (input: any) => {
      rec('queueRenewals', input);
      if (over.refuseReportOff && input.sandbox) throw badReq('Invalid request body');
      queued = input;
      batchId = id('batch');
      hide(over.hiddenRows?.onQueue);
      const out: Renewal[] = input.licenseeIds.map((lid: string) => {
        const npn = licensees.get(lid)!.npn;
        const scenario = npn.endsWith('7') ? 'fee_above_cap' : npn.endsWith('9') ? 'fail' : 'complete';
        const r: any = { id: id('ren'), batchId, licenseeId: lid, status: 'queued', feeCents: null, needsInput: null, scenario, reads: 0 };
        renewals.set(r.id, r);
        emit('renewal.queued', r);
        return r;
      });
      return { batchId, renewals: out };
    },
    getRenewal: async (rid: string) => {
      rec('getRenewal', rid);
      const r: any = renewals.get(rid)!;
      r.reads += 1;
      if (r.status === 'queued') {
        r.status = 'running';
        emit('renewal.started', r);
      } else if (r.status === 'running') {
        if (r.scenario === 'fail') {
          r.status = 'failed';
          emit('renewal.failed', r);
        } else if (r.scenario === 'fee_above_cap' && !r.approved) {
          r.status = 'needs_input';
          r.feeCents = 60000;
          r.needsInput = { code: 'fee_above_cap', message: '', action: '' };
          emit('renewal.needs_input', r);
        } else {
          r.status = 'completed';
          emit('renewal.payment_submitted', r);
          emit('renewal.completed', r);
        }
      }
      if ([...renewals.values()].every((x) => ['completed', 'failed'].includes(x.status)) && !events.some((e) => e.type === 'batch.completed')) emit('batch.completed');
      return { ...r };
    },
    approveFee: async (rid: string, cap: number) => {
      rec('approveFee', rid, cap);
      const r: any = renewals.get(rid)!;
      r.approved = true;
      r.status = 'running';
      r.needsInput = null;
      return { ...r };
    },
    getReceiptPdf: async (rid: string) => (rec('getReceiptPdf', rid), new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])),
    listReceipts: async () => ({ data: [...renewals.values()].filter((r) => r.status === 'completed').map((r) => ({ renewalId: r.id })), hasMore: false, nextCursor: null }),
    getBatch: async () => ({ reportRecipientCount: queued?.sandbox?.report === false ? 0 : 2 }),
    cancelRenewal: async (rid: string) => rec('cancelRenewal', rid),
    deleteLicensee: async (lid: string) => {
      rec('deleteLicensee', lid);
      licensees.get(lid)!.deleted = true;
    },
    deleteWebhook: async (w: string) => rec('deleteWebhook', w),
  };
  const http: any = {
    request: async (o: any) => {
      rec('http', o.method, o.path);
      if (o.path.endsWith('openapi.json')) return { paths: { '/api/v1/licensing/renewals': {}, '/api/v1/licensing/licensees': {} } };
      if (o.method === 'POST' && o.body?.licensees?.length > 500) {
        if (!over.acceptBadWrites) throw badReq('Invalid request body');
        return { data: await lic.createLicensees(o.body.licensees) };
      }
      throw new Error('unexpected');
    },
  };
  return { lic, http, calls };
}

/** A virtual clock: each sleep moves time on a second, so a wait that never ends hits the deadline at once. */
const fast = () => {
  let clock = 1_800_000_000_000;
  return { now: () => clock, sleep: async () => { clock += 1000; }, pollMs: 0, timeoutMs: 60_000 };
};

describe('runLicensingDoctor', () => {
  it('passes every check on a healthy sandbox API, with webhook checks skipped without a URL', async () => {
    const { lic, http } = fakeApi();
    const report = await runLicensingDoctor(lic, http, fast());
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(report.checks.map((c) => c.id)).toEqual(DOCTOR_CHECKS.map(([id]) => id));
    const fails = report.checks.filter((c) => c.status === 'fail');
    expect(fails).toEqual([]);
    expect(report.verdict).toBe('pass');
    expect(byId.webhook_register.status).toBe('skip');
    expect(byId.registered_webhooks.status).toBe('warn');
    expect(byId.report).toMatchObject({ status: 'pass', detail: 'batch names 0 report recipients' });
    expect(byId.final_statuses.detail).toBe('completed, completed, failed');
  });

  it('queues with report email off and never sends mode live', async () => {
    const { lic, http, calls } = fakeApi();
    await runLicensingDoctor(lic, http, fast());
    const queue = calls.filter((c) => c.method === 'queueRenewals');
    expect(queue).toHaveLength(1);
    expect(queue[0].args[0]).toMatchObject({ mode: 'sandbox', sandbox: { report: false } });
    expect(JSON.stringify(calls)).not.toContain('"live"');
    for (const c of calls.filter((x) => x.method === 'createLicensees')) {
      for (const row of c.args[0] as any[]) expect(row.mode).toBe('sandbox');
    }
  });

  it('checks a registered endpoint against every event its filter names, not the rows it happens to have', async () => {
    const all = await runLicensingDoctor(fakeApi({ registered: { events: [] } }).lic as any, fakeApi().http, fast());
    expect(all.checks.find((c) => c.id === 'registered_deliveries')).toMatchObject({ status: 'pass', detail: 'hook-1: 13 of 13 delivered' });

    const api = fakeApi({ registered: { events: [], skipType: 'batch.completed' } });
    const missing = await runLicensingDoctor(api.lic, api.http, fast());
    expect(missing.checks.find((c) => c.id === 'registered_deliveries')).toMatchObject({ status: 'fail', detail: 'hook-1: 12 of 13 delivered, 1 not yet' });

    const f = fakeApi({ registered: { events: ['renewal.completed'] } });
    const filtered = await runLicensingDoctor(f.lic, f.http, fast());
    expect(filtered.checks.find((c) => c.id === 'registered_deliveries')).toMatchObject({ status: 'pass', detail: 'hook-1: 2 of 2 delivered' });
  });

  it('stops at the queue when the server refuses report off, and still cleans up', async () => {
    const { lic, http, calls } = fakeApi({ refuseReportOff: true });
    const report = await runLicensingDoctor(lic, http, fast());
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.queue.status).toBe('fail');
    expect(byId.queue.detail).toContain('does not take sandbox.report false');
    expect(calls.filter((c) => c.method === 'queueRenewals')).toHaveLength(1);
    expect(byId.approve_fee.status).toBe('skip');
    expect(calls.filter((c) => c.method === 'deleteLicensee').length).toBe(4);
    expect(report.verdict).toBe('fail');
  });

  it('settles event_feed when the feed head read fails, and still returns a report after cleanup', async () => {
    const { lic, http, calls } = fakeApi({ feedHeadFails: true });
    const report = await runLicensingDoctor(lic, http, fast());
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.event_feed.status).toBe('fail');
    expect(byId.event_feed.detail).toContain('feed head');
    expect(byId.queue.status).toBe('skip');
    expect(byId.cleanup.status).toBe('pass');
    expect(calls.filter((c) => c.method === 'queueRenewals')).toHaveLength(0);
  });

  it('pages the event feed past a page whose rows the server hides, before and after the batch', async () => {
    const head = fakeApi({ hiddenRows: { atStart: 600 } });
    const headReport = await runLicensingDoctor(head.lic, head.http, fast());
    expect(headReport.checks.find((c) => c.id === 'event_feed')?.status).toBe('pass');
    // the order check read only this run: the head read moved past the hidden rows
    expect(head.calls.filter((c) => c.method === 'listEvents').some((c) => (c.args[0] as any).after === 600)).toBe(true);

    const mid = fakeApi({ hiddenRows: { onQueue: 600 } });
    const midReport = await runLicensingDoctor(mid.lic, mid.http, fast());
    expect(midReport.checks.find((c) => c.id === 'event_feed')).toMatchObject({ status: 'pass' });
  });

  it('cleans up every licensee a broken idempotency replay or reuse creates', async () => {
    const { lic, http, calls } = fakeApi({ brokenReplay: true });
    const report = await runLicensingDoctor(lic, http, fast());
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.error_idempotency.status).toBe('fail');
    const created = calls.filter((c) => c.method === 'createLicensee' && (c.args[0] as any).externalRef?.includes('-idem')).length;
    expect(created).toBe(3);
    const deleted = calls.filter((c) => c.method === 'deleteLicensee').map((c) => c.args[0]);
    // three intake licensees plus the first, the replay and the reuse
    expect(deleted).toHaveLength(6);
    expect(new Set(deleted).size).toBe(6);
  });

  it('cleans up every licensee a regressed bad-NPN or over-limit check creates', async () => {
    const { lic, http, calls } = fakeApi({ acceptBadWrites: true });
    const report = await runLicensingDoctor(lic, http, fast());
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.error_bad_npn.status).toBe('fail');
    expect(byId.error_over_limit.status).toBe('fail');
    const deleted = new Set(calls.filter((c) => c.method === 'deleteLicensee').map((c) => c.args[0]));
    // three intake licensees, the letter NPN, 501 over-limit rows, and the idempotency licensee
    expect(deleted.size).toBe(3 + 1 + 501 + 1);
    expect(byId.cleanup.status).toBe('pass');
  });

  it('pages the delivery logs past other traffic before calling a delivery missing', async () => {
    const api = fakeApi({ registered: { events: [] }, noise: 250 });
    const report = await runLicensingDoctor(api.lic, api.http, { ...fast(), webhook: { url: 'https://example.com/hook' } });
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.registered_deliveries).toMatchObject({ status: 'pass', detail: 'hook-1: 13 of 13 delivered' });
    expect(byId.webhook_deliveries.status).toBe('pass');
  });

  it('fails the test webhook when one event is missing even though another delivery of its type arrived', async () => {
    const api = fakeApi({ dropFirstQueued: true });
    const report = await runLicensingDoctor(api.lic, api.http, { ...fast(), webhook: { url: 'https://example.com/hook' } });
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.webhook_deliveries.status).toBe('fail');
    expect(byId.webhook_deliveries.detail).toContain('1 of 13 events not delivered');
  });

  it('requires a verified receipt of every expected event at the local receiver, not one per type', async () => {
    const api = fakeApi();
    const received = () => {
      const evs = api.lic.allEvents() as LicensingEvent[];
      const skip = evs.find((e) => e.type === 'renewal.queued')?.id;
      return evs.filter((e) => e.id !== skip).map((e) => ({ eventId: e.id, type: e.type, verified: true }));
    };
    const report = await runLicensingDoctor(api.lic, api.http, { ...fast(), webhook: { url: 'https://example.com/hook', received } });
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.webhook_deliveries.status).toBe('fail');
    expect(byId.webhook_deliveries.detail).toContain('receiver lacks a verified delivery of 1 events');
  });
});

describe('startWebhookReceiver', () => {
  const sign = (payload: string, keys: string[], t: number) =>
    `t=${t},${keys.map((k) => `v1=${createHmac('sha256', k).update(`${t}.${payload}`, 'utf8').digest('hex')}`).join(',')}`;

  it('answers 200 only when a delivery verifies under every key it holds (rotation overlap)', async () => {
    const rx = await startWebhookReceiver(0);
    try {
      rx.setKeys(['whsec_new', 'whsec_old']);
      const t = Math.floor(Date.now() / 1000);
      const post = async (payload: string, header: string) =>
        (await fetch(`http://127.0.0.1:${rx.port}/`, { method: 'POST', body: payload, headers: { 'Delegance-Signature': header } })).status;
      const p1 = JSON.stringify({ id: 'ev1', type: 'renewal.queued' });
      const p2 = JSON.stringify({ id: 'ev2', type: 'renewal.started' });
      expect(await post(p1, sign(p1, ['whsec_new', 'whsec_old'], t))).toBe(200);
      expect(await post(p2, sign(p2, ['whsec_new'], t))).toBe(400);
      expect(rx.received()).toEqual([
        { eventId: 'ev1', type: 'renewal.queued', verified: true },
        { eventId: 'ev2', type: 'renewal.started', verified: false },
      ]);
    } finally {
      await rx.close();
    }
  });

  it('answers 400 to a JSON null, number or array body and keeps serving', async () => {
    const rx = await startWebhookReceiver(0);
    try {
      rx.setKeys(['whsec_new']);
      const post = async (payload: string) => (await fetch(`http://127.0.0.1:${rx.port}/`, { method: 'POST', body: payload, headers: { 'Delegance-Signature': 't=1,v1=00' } })).status;
      expect(await post('null')).toBe(400);
      expect(await post('42')).toBe(400);
      expect(await post('[1]')).toBe(400);
      const t = Math.floor(Date.now() / 1000);
      const ok = JSON.stringify({ id: 'ev3', type: 'batch.completed' });
      expect((await fetch(`http://127.0.0.1:${rx.port}/`, { method: 'POST', body: ok, headers: { 'Delegance-Signature': sign(ok, ['whsec_new'], t) } })).status).toBe(200);
      expect(rx.received().map((r) => r.verified)).toEqual([false, false, false, true]);
    } finally {
      await rx.close();
    }
  });
});

describe('checkFeedOrder', () => {
  const ev = (seq: number, type: string, renewalId?: string): LicensingEvent =>
    ({ id: `e${seq}`, seq, type, createdAt: '', mode: 'sandbox', data: renewalId ? { renewal: { id: renewalId } } : { batch: { id: 'b1' } } }) as any;

  it('accepts the scenario order and flags a missing or reordered event', () => {
    const scen = new Map([['r1', 'fail' as const]]);
    expect(checkFeedOrder([ev(1, 'renewal.queued', 'r1'), ev(2, 'renewal.started', 'r1'), ev(3, 'renewal.failed', 'r1'), ev(4, 'batch.completed')], scen, 'b1')).toEqual([]);
    expect(checkFeedOrder([ev(2, 'renewal.queued', 'r1'), ev(1, 'renewal.started', 'r1'), ev(3, 'renewal.failed', 'r1')], scen, 'b1')).toHaveLength(2);
  });
});
