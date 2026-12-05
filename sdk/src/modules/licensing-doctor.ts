/**
 * Licensing doctor: a self-check of a partner integration against the live
 * API, with the partner's own key.
 *
 * It runs the whole sandbox flow and reports a checklist: the key reaches
 * the API, intake, readiness blocked and then ready, the error paths (bad
 * NPN, duplicate, another account's id, over the per-request limit, an
 * Idempotency-Key replay and reuse), an optional webhook to your receiver
 * with a key rotation, one batch of the three sandbox scenarios, the fee
 * approval, the event feed, deliveries to every endpoint you registered,
 * receipts, and cleanup.
 *
 * Safe on a production key. Every licensee and the batch are sandbox: no
 * NIPR filing and no charge. The batch is queued with `sandbox.report:
 * false`, so no report email or daily digest line goes to anyone; a server
 * that does not accept that flag refuses the batch and the doctor stops
 * there rather than mail your account owner. Nothing here sends mode `live`.
 *
 * The run's events carry `mode: "sandbox"` and go to every webhook endpoint
 * you registered, as any sandbox run's do: that is how the doctor checks your
 * own receiver. A handler that acts on events should branch on `mode`.
 */

import { randomInt, randomUUID } from 'crypto';
import type { HttpClient } from '../utils/http';
import { DeleganceError } from '../types';
import {
  LICENSING_ATTESTATION_DETAIL_VERSION,
  LICENSING_ATTESTATION_SLUGS,
  LICENSING_MAX_BULK,
  LICENSING_QUESTION_SET_VERSION,
  LICENSING_STATEMENT_VERSION,
  type BulkLicenseeResponse,
  type CreateLicenseeInput,
  type LicensingEvent,
  type LicensingEventType,
  type LicensingModule,
  type Renewal,
  type SandboxScenario,
  type UpdateLicenseeInput,
  type WebhookDelivery,
} from './licensing';

export type DoctorStatus = 'pass' | 'fail' | 'warn' | 'skip';

export interface DoctorCheck {
  id: DoctorCheckId;
  title: string;
  status: DoctorStatus;
  /** Ids, codes and counts only: never a name, an NPN or a key. */
  detail: string;
  ms?: number;
}

export interface DoctorReport {
  verdict: 'pass' | 'fail';
  runId: string;
  startedAt: string;
  finishedAt: string;
  checks: DoctorCheck[];
  ids: { licenseeIds: string[]; batchId: string | null; renewalIds: string[]; webhookId: string | null };
}

/** A delivery your receiver took, for the doctor to judge. */
export interface DoctorReceivedWebhook {
  eventId: string;
  type: string;
  /** The delivery verified under every key the doctor handed you through onKeys. */
  verified: boolean;
}

export interface DoctorWebhookOptions {
  /** A public https URL that reaches your receiver. The doctor registers it for this run and deletes it after. */
  url: string;
  /**
   * Called with the keys a delivery must verify under: the new key first,
   * then, after the rotation, the previous one too (both v1 signatures).
   */
  onKeys?(keys: string[]): void;
  /** What your receiver took so far. Without it, the doctor judges the delivery log only. */
  received?(): DoctorReceivedWebhook[];
}

export interface DoctorOptions {
  /** Register a temporary webhook to your receiver, rotate its key, and check every event type reaches it. */
  webhook?: DoctorWebhookOptions;
  /** An id from another account, to prove it reads 404. Default: a random UUID. */
  foreignLicenseeId?: string;
  /** Who authorized the sandbox batch. Default "Integration self-check". */
  authorizedBy?: { name: string; email: string };
  /** Overall wait for the sandbox renewals and deliveries. Default 300000 (5 minutes). */
  timeoutMs?: number;
  /** Poll interval. Default 3000. */
  pollMs?: number;
  /** Keep the licensees and the webhook. Default false: they are deleted at the end. */
  keep?: boolean;
  /**
   * Internal: `on` lets the batch report go to the account's owners. Only for
   * an account whose owner is a delivery sink. Default `off`.
   */
  report?: 'off' | 'on';
  /** Called as each check settles, for progress output. */
  onCheck?(check: DoctorCheck): void;
  /** For tests. */
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

export const DOCTOR_CHECKS = [
  ['openapi', 'The API answers and publishes its OpenAPI document'],
  ['key_read', 'Your key reads licensees'],
  ['registered_webhooks', 'Your registered webhook endpoints are active'],
  ['intake', 'Create three sandbox licensees (individual, business, WA individual)'],
  ['readiness_blocked', 'Readiness names what is missing before the attestation'],
  ['error_bad_npn', 'A bad NPN is refused with 400'],
  ['error_duplicate', 'A duplicate NPN is reported on its row'],
  ['error_not_found', "Another account's licensee id reads 404"],
  // A literal, not LICENSING_MAX_BULK: licensing.ts imports this module, so under CommonJS
  // its constants are not yet initialized while this table is built.
  ['error_over_limit', 'More than 500 licensees in one request is refused'],
  ['error_idempotency', 'An Idempotency-Key replays its first answer and refuses a different body'],
  ['attestation', 'Attestation, signature, consent, biographic answers, designated producer and WA consent'],
  ['readiness_ready', 'Every licensee reads ready'],
  ['webhook_register', 'Register a webhook to your receiver'],
  ['webhook_rotate', 'Rotate its signing key; the old key keeps signing'],
  ['queue', 'Queue one sandbox batch with report email off'],
  ['approve_fee', 'Approve the held fee'],
  ['final_statuses', 'Renewals finish completed, completed, failed'],
  ['event_feed', 'The event feed holds every event in order'],
  ['webhook_deliveries', 'Every event type reached the test webhook'],
  ['registered_deliveries', "Your registered endpoints took this run's sandbox events"],
  ['receipts', 'A receipt PDF downloads and the receipt list names it'],
  ['report', 'No report email for this batch'],
  ['cleanup', 'Delete the test webhook and licensees'],
] as const;

export type DoctorCheckId = (typeof DOCTOR_CHECKS)[number][0];

const TITLES = Object.fromEntries(DOCTOR_CHECKS) as Record<DoctorCheckId, string>;

/** The sandbox outcome each NPN ending drives. */
export const DOCTOR_LICENSEES: ReadonlyArray<{ key: 'A' | 'B' | 'C'; ending: string; scenario: SandboxScenario; expected: 'completed' | 'failed' }> = [
  { key: 'A', ending: '1', scenario: 'complete', expected: 'completed' },
  { key: 'B', ending: '7', scenario: 'fee_above_cap', expected: 'completed' },
  { key: 'C', ending: '9', scenario: 'fail', expected: 'failed' },
];

/** Each scenario's renewal event types, in order. approve-fee writes no event. */
export function expectedEventTypes(s: SandboxScenario): LicensingEventType[] {
  switch (s) {
    case 'complete':
      return ['renewal.queued', 'renewal.started', 'renewal.payment_submitted', 'renewal.completed'];
    case 'fee_above_cap':
      return ['renewal.queued', 'renewal.started', 'renewal.needs_input', 'renewal.payment_submitted', 'renewal.completed'];
    case 'fail':
      return ['renewal.queued', 'renewal.started', 'renewal.failed'];
    default:
      return [];
  }
}

export const DOCTOR_EVENT_TYPES: readonly LicensingEventType[] = [
  'renewal.queued',
  'renewal.started',
  'renewal.needs_input',
  'renewal.payment_submitted',
  'renewal.completed',
  'renewal.failed',
  'batch.completed',
];

/** The feed must hold each renewal's scenario events in seq order, and one batch.completed. */
export function checkFeedOrder(events: LicensingEvent[], scenarios: Map<string, SandboxScenario>, batchId: string): string[] {
  const problems: string[] = [];
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  for (const [renewalId, scenario] of scenarios) {
    const got = sorted.filter((e) => e.data?.renewal?.id === renewalId && e.type.startsWith('renewal.')).map((e) => e.type);
    const want = expectedEventTypes(scenario);
    if (got.join(',') !== want.join(',')) problems.push(`renewal ${renewalId}: got [${got.join(',')}] want [${want.join(',')}]`);
  }
  const done = sorted.filter((e) => e.type === 'batch.completed' && e.data?.batch?.id === batchId).length;
  if (done !== 1) problems.push(`batch ${batchId}: ${done} batch.completed, want 1`);
  return problems;
}

/** Event ids and types of this run: the feed events naming its renewals or its batch. */
export function runEvents(events: LicensingEvent[], renewalIds: Set<string>, batchId: string): LicensingEvent[] {
  return events.filter((e) => (e.data?.renewal?.id && renewalIds.has(e.data.renewal.id)) || e.data?.batch?.id === batchId || e.data?.renewal?.batchId === batchId);
}

export function errorText(err: unknown): string {
  const e = err as DeleganceError;
  const parts = [e?.name ?? 'Error'];
  if (typeof e?.statusCode === 'number') parts.push(String(e.statusCode));
  if (e?.reason) parts.push(e.reason);
  else if (e?.code) parts.push(String(e.code));
  return `${parts.join(' ')}: ${String(e?.message ?? err).replace(/\s+/g, ' ').slice(0, 160)}`;
}

function looksLikePdf(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}

function allNo(): Record<string, { answer: 'no' }> {
  return Object.fromEntries(LICENSING_ATTESTATION_SLUGS.map((s) => [s, { answer: 'no' as const }]));
}

function isTerminal(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'canceled';
}

const FEE_CAP_CENTS = 50_000;

/** Pages of delivery log read per endpoint before giving up on finding this run's events. */
const MAX_DELIVERY_PAGES = 50;

/**
 * The newest delivery row of each wanted event on one endpoint. The log is
 * newest first and holds other runs and other traffic, so this follows the
 * cursor until every wanted event is found or the log runs out.
 */
export async function deliveriesFor(lic: LicensingModule, webhookId: string, want: Set<string>): Promise<Map<string, WebhookDelivery>> {
  const found = new Map<string, WebhookDelivery>();
  if (want.size === 0) return found;
  let cursor: string | undefined;
  for (let i = 0; i < MAX_DELIVERY_PAGES; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const page = await lic.listDeliveries(webhookId, { limit: 100, ...(cursor ? { cursor } : {}) });
    for (const d of page.data) if (want.has(d.eventId) && !found.has(d.eventId)) found.set(d.eventId, d);
    if (found.size === want.size || !page.hasMore || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return found;
}

/**
 * Run the self-check. Each check settles once; a failure that makes the
 * rest meaningless stops the run there, and the remaining checks read skip.
 */
export async function runLicensingDoctor(lic: LicensingModule, http: HttpClient, opts: DoctorOptions = {}): Promise<DoctorReport> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? 3000;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const runId = `${now().toString(36)}${randomInt(36 ** 3).toString(36)}`;
  const startedAt = new Date(now()).toISOString();
  const results = new Map<DoctorCheckId, DoctorCheck>();
  const ids: DoctorReport['ids'] = { licenseeIds: [], batchId: null, renewalIds: [], webhookId: null };

  const settle = (id: DoctorCheckId, status: DoctorStatus, detail: string, t0?: number) => {
    const c: DoctorCheck = { id, title: TITLES[id], status, detail };
    if (t0 !== undefined) c.ms = now() - t0;
    results.set(id, c);
    opts.onCheck?.(c);
  };

  const licenseeIds: string[] = [];
  const extraLicenseeIds: string[] = [];
  let webhookId: string | null = null;
  const renewals = new Map<string, Renewal>();
  const scenarios = new Map<string, SandboxScenario>();

  try {
    await steps();
  } finally {
    await cleanup();
  }

  const checks = DOCTOR_CHECKS.map(([id, title]) => results.get(id) ?? { id, title, status: 'skip' as const, detail: 'not reached' });
  return {
    verdict: checks.some((c) => c.status === 'fail') ? 'fail' : 'pass',
    runId,
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    checks,
    ids,
  };

  // ------------------------------------------------------------------ steps

  async function steps(): Promise<void> {
    let t = now();
    try {
      const doc = await http.request<{ paths?: Record<string, unknown> }>({ method: 'GET', path: '/api/v1/licensing/openapi.json' });
      const paths = Object.keys(doc?.paths ?? {});
      if (!paths.includes('/api/v1/licensing/renewals')) settle('openapi', 'fail', 'no /api/v1/licensing/renewals path', t);
      else settle('openapi', 'pass', `${paths.length} paths`, t);
    } catch (err) {
      settle('openapi', 'fail', errorText(err), t);
    }

    t = now();
    try {
      const page = await lic.listLicensees({ limit: 1 });
      settle('key_read', 'pass', `licensees readable${page.hasMore ? ', more than one on file' : ''}`, t);
    } catch (err) {
      settle('key_read', 'fail', `${errorText(err)}. Use a key with licensing:read and licensing:write on a licensing account.`, t);
      return;
    }

    t = now();
    const registered: Array<{ id: string; events: LicensingEventType[] }> = [];
    try {
      const hooks = await lic.listWebhooks({ limit: 100 });
      const live = hooks.data.filter((h) => h.isActive);
      const failing = hooks.data.filter((h) => h.isActive && h.consecutiveFailures > 0);
      registered.push(...live.map((h) => ({ id: h.id, events: h.events ?? [] })));
      if (live.length === 0) settle('registered_webhooks', 'warn', 'no webhook registered: you rely on polling or the event feed');
      else if (failing.length) settle('registered_webhooks', 'warn', `${live.length} active, ${failing.length} with recent failed deliveries: ${failing.map((h) => h.id).join(',')}`, t);
      else settle('registered_webhooks', 'pass', `${live.length} active: ${live.map((h) => h.id).join(',')}`, t);
    } catch (err) {
      settle('registered_webhooks', 'fail', errorText(err), t);
    }

    // ---- intake: A individual TX, B business TX, C individual WA
    t = now();
    const base6 = randomInt(100000, 1000000);
    const npn = (ending: string) => `${base6}${ending}`;
    const rows: CreateLicenseeInput[] = [
      {
        mode: 'sandbox',
        externalRef: `doctor-${runId}-A`,
        licenseeType: 'individual',
        firstName: 'Doctor',
        lastName: 'Check A',
        npn: npn('1'),
        residentState: 'TX',
        renewStates: ['TX'],
        licenseLines: ['property', 'casualty'],
        contactEmail: 'doctor-a@example.com',
      },
      {
        mode: 'sandbox',
        externalRef: `doctor-${runId}-B`,
        licenseeType: 'business',
        businessName: 'Doctor Check Agency',
        npn: npn('7'),
        residentState: 'TX',
        renewStates: ['TX'],
        licenseLines: ['property', 'casualty'],
        contactEmail: 'doctor-b@example.com',
      },
      {
        mode: 'sandbox',
        externalRef: `doctor-${runId}-C`,
        licenseeType: 'individual',
        firstName: 'Doctor',
        lastName: 'Check C',
        npn: npn('9'),
        residentState: 'WA',
        renewStates: ['WA'],
        licenseLines: ['life', 'accident_health'],
        contactEmail: 'doctor-c@example.com',
      },
    ];
    try {
      const res = await lic.createLicensees(rows);
      for (const r of res.results) if ('id' in r) licenseeIds[r.index] = r.id;
      ids.licenseeIds = [...licenseeIds];
      const bad = res.results.filter((r) => !('id' in r));
      if (bad.length || licenseeIds.filter(Boolean).length !== rows.length) {
        const codes = bad.flatMap((r) => ('errors' in r ? r.errors.map((e) => `${r.index}:${e.field}:${e.code}`) : []));
        settle('intake', 'fail', `created ${res.created}, failed ${res.failed} ${codes.join(' ')}`.trim(), t);
        return;
      }
      settle('intake', 'pass', `licensees ${licenseeIds.join(',')}`, t);
    } catch (err) {
      settle('intake', 'fail', errorText(err), t);
      return;
    }

    // ---- readiness before the attestation names the right fields
    t = now();
    try {
      const wantFields: string[][] = [['attestation', 'consent', 'biographic.usCitizen'], ['attestation', 'designatedProducer'], ['attestation', 'communicationsConsent']];
      const problems: string[] = [];
      for (let i = 0; i < licenseeIds.length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const r = await lic.readiness(licenseeIds[i]);
        const fields = r.blockers.map((b) => b.field);
        const lack = wantFields[i].filter((f) => !fields.includes(f));
        if (r.ready || lack.length) problems.push(`${rows[i].externalRef}: ready=${r.ready}, not named: ${lack.join(',') || '-'}`);
      }
      settle('readiness_blocked', problems.length ? 'fail' : 'pass', problems.join('; ') || 'each licensee blocked on the fields it lacks', t);
    } catch (err) {
      settle('readiness_blocked', 'fail', errorText(err), t);
    }

    await errorPaths(npn);

    // ---- attestation and the NIPR fields
    t = now();
    try {
      const at = new Date(now()).toISOString();
      const patches: UpdateLicenseeInput[] = rows.map((row, i) => {
        const signerName = row.businessName ?? `${row.firstName} ${row.lastName}`;
        const signerEmail = row.contactEmail!;
        const patch: UpdateLicenseeInput = {
          attestation: { questionSetVersion: LICENSING_QUESTION_SET_VERSION, detailVersion: LICENSING_ATTESTATION_DETAIL_VERSION, answers: allNo() },
          attestationSigned: { signerName, signerEmail, relationship: 'self', signedAt: at },
          consent: { signerName, signerEmail, acceptedAt: at, statementVersion: LICENSING_STATEMENT_VERSION },
          biographic: row.licenseeType === 'business' ? { financialInstitutionAffiliated: false } : { usCitizen: true, financialInstitutionAffiliated: false },
        };
        if (i === 1) patch.designatedProducer = { firstName: 'Doctor', lastName: 'Producer', npn: npn('5') };
        if (i === 2) patch.communicationsConsent = true;
        return patch;
      });
      for (let i = 0; i < licenseeIds.length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await lic.updateLicensee(licenseeIds[i], patches[i]);
      }
      settle('attestation', 'pass', `${licenseeIds.length} licensees updated`, t);
    } catch (err) {
      settle('attestation', 'fail', errorText(err), t);
      return;
    }

    t = now();
    try {
      const problems: string[] = [];
      for (const id of licenseeIds) {
        // eslint-disable-next-line no-await-in-loop
        const r = await lic.readiness(id);
        if (!r.ready) problems.push(`${id}: ${r.blockers.map((b) => `${b.field}:${b.code}`).join(',')}`);
      }
      settle('readiness_ready', problems.length ? 'fail' : 'pass', problems.join('; ') || 'all ready', t);
      if (problems.length) return;
    } catch (err) {
      settle('readiness_ready', 'fail', errorText(err), t);
      return;
    }

    // ---- the test webhook, with a key rotation before any event
    const keys: string[] = [];
    if (opts.webhook) {
      t = now();
      try {
        const hook = await lic.createWebhook({ url: opts.webhook.url });
        webhookId = hook.id;
        ids.webhookId = hook.id;
        keys.push(hook.signingKey);
        opts.webhook.onKeys?.([...keys]);
        settle('webhook_register', 'pass', `webhook ${hook.id}`, t);
      } catch (err) {
        settle('webhook_register', 'fail', errorText(err), t);
      }
      if (webhookId) {
        t = now();
        try {
          const rotated = await lic.rotateWebhook(webhookId);
          const until = rotated.previousKeyValidUntil ? Date.parse(rotated.previousKeyValidUntil) : NaN;
          if (!rotated.signingKey || rotated.signingKey === keys[0]) settle('webhook_rotate', 'fail', 'rotate returned no new key', t);
          else if (!(until > now())) settle('webhook_rotate', 'fail', 'previousKeyValidUntil is not in the future', t);
          else {
            keys.unshift(rotated.signingKey);
            opts.webhook.onKeys?.([...keys]);
            settle('webhook_rotate', 'pass', `old key valid ${Math.round((until - now()) / 3_600_000)} h more; deliveries must verify under both`, t);
          }
        } catch (err) {
          settle('webhook_rotate', 'fail', errorText(err), t);
        }
      }
    } else {
      settle('webhook_register', 'skip', 'no --webhook-url: pass a public https URL to your receiver to check deliveries and signatures');
      settle('webhook_rotate', 'skip', 'no test webhook');
    }

    // ---- the feed head, so the order check reads only this run. The server can
    // return an empty page while nextAfter moves past rows it hides, so only a
    // cursor that stops moving ends a read.
    let feedAfter = 0;
    t = now();
    try {
      for (let i = 0; i < 1000; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const page = await lic.listEvents({ after: feedAfter, limit: 500 });
        if (!(page.nextAfter > feedAfter)) break;
        feedAfter = page.nextAfter;
      }
    } catch (err) {
      settle('event_feed', 'fail', `reading the feed head before the batch: ${errorText(err)}`, t);
      return;
    }

    // ---- one sandbox batch, report off unless the caller owns a sink account
    t = now();
    const reportOn = opts.report === 'on';
    const by = opts.authorizedBy ?? { name: 'Integration self-check', email: 'self-check@example.com' };
    try {
      const q = await lic.queueRenewals({
        mode: 'sandbox',
        licenseeIds,
        authorization: { authorizedByName: by.name, authorizedByEmail: by.email, feeCapCents: FEE_CAP_CENTS, statementVersion: LICENSING_STATEMENT_VERSION },
        ...(reportOn ? {} : { sandbox: { report: false } }),
      });
      ids.batchId = q.batchId;
      for (const r of q.renewals) renewals.set(r.licenseeId, r);
      licenseeIds.forEach((lid, i) => {
        const r = renewals.get(lid);
        if (r) scenarios.set(r.id, DOCTOR_LICENSEES[i].scenario);
      });
      ids.renewalIds = [...scenarios.keys()];
      if (scenarios.size !== licenseeIds.length) {
        settle('queue', 'fail', `batch ${q.batchId} returned ${q.renewals.length} renewals`, t);
        return;
      }
      settle('queue', 'pass', `batch ${q.batchId}, report ${reportOn ? 'on' : 'off'}`, t);
    } catch (err) {
      const e = err as DeleganceError;
      const hint = e?.statusCode === 400 && !reportOn ? ' (this server does not take sandbox.report false yet; the doctor stops rather than mail your owners)' : '';
      settle('queue', 'fail', `${errorText(err)}${hint}`, t);
      return;
    }
    const batchId = ids.batchId!;
    const deadline = now() + timeoutMs;

    // ---- poll to terminal, approving the held fee once
    t = now();
    let approved = false;
    const latest = new Map<string, Renewal>();
    while (now() < deadline) {
      for (const renewalId of scenarios.keys()) {
        const prev = latest.get(renewalId);
        if (prev && isTerminal(prev.status)) continue;
        try {
          // eslint-disable-next-line no-await-in-loop
          const r = await lic.getRenewal(renewalId);
          latest.set(renewalId, r);
          if (!approved && r.status === 'needs_input' && r.needsInput?.code === 'fee_above_cap' && r.feeCents != null) {
            const at = now();
            approved = true;
            try {
              // eslint-disable-next-line no-await-in-loop
              const after = await lic.approveFee(renewalId, r.feeCents + 1000);
              latest.set(renewalId, after);
              settle('approve_fee', 'pass', `renewal ${renewalId}: fee ${r.feeCents} over cap ${FEE_CAP_CENTS}, approved, now ${after.status}`, at);
            } catch (err) {
              settle('approve_fee', 'fail', `renewal ${renewalId}: ${errorText(err)}`, at);
            }
          }
        } catch {
          // a transient read error: the next round reads it again
        }
      }
      if (latest.size === scenarios.size && [...latest.values()].every((r) => isTerminal(r.status))) break;
      // eslint-disable-next-line no-await-in-loop
      await sleep(pollMs);
    }
    if (!results.has('approve_fee')) settle('approve_fee', 'fail', 'the fee_above_cap renewal never held at needs_input');
    const finalProblems = licenseeIds
      .map((lid, i) => {
        const r = renewals.get(lid);
        const got = r ? latest.get(r.id)?.status : undefined;
        return got === DOCTOR_LICENSEES[i].expected ? null : `${r?.id ?? lid} ${got ?? 'unread'}, want ${DOCTOR_LICENSEES[i].expected}`;
      })
      .filter((x): x is string => x !== null);
    settle('final_statuses', finalProblems.length ? 'fail' : 'pass', finalProblems.join('; ') || 'completed, completed, failed', t);

    // ---- event feed, in order
    t = now();
    const feed: LicensingEvent[] = [];
    let cursor = feedAfter;
    let feedProblems = checkFeedOrder(feed, scenarios, batchId);
    while (true) {
      try {
        for (let i = 0; i < 1000; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          const page = await lic.listEvents({ after: cursor, limit: 500 });
          feed.push(...page.data);
          if (!(page.nextAfter > cursor)) break;
          cursor = page.nextAfter;
        }
      } catch {
        // read again next round
      }
      feedProblems = checkFeedOrder(feed, scenarios, batchId);
      if (feedProblems.length === 0 || now() >= deadline) break;
      // eslint-disable-next-line no-await-in-loop
      await sleep(pollMs);
    }
    settle('event_feed', feedProblems.length ? 'fail' : 'pass', feedProblems.join('; ') || `${runEvents(feed, new Set(scenarios.keys()), batchId).length} events in order`, t);
    const mine = runEvents(feed, new Set(scenarios.keys()), batchId);
    const mineIds = new Set(mine.map((e) => e.id));

    // ---- the test webhook: every type delivered and verified
    if (opts.webhook && webhookId) {
      t = now();
      let detail = '';
      let ok = false;
      while (true) {
        const problems: string[] = [];
        try {
          // eslint-disable-next-line no-await-in-loop
          const byEvent = await deliveriesFor(lic, webhookId, mineIds);
          const delivered = mine.filter((e) => byEvent.get(e.id)?.status === 'delivered');
          const types = new Set(delivered.map((e) => e.type));
          const lackLog = DOCTOR_EVENT_TYPES.filter((ty) => !types.has(ty));
          if (lackLog.length) problems.push(`delivery log lacks ${lackLog.join(',')}`);
          const undelivered = mine.filter((e) => byEvent.get(e.id)?.status !== 'delivered');
          if (undelivered.length) problems.push(`${undelivered.length} of ${mine.length} events not delivered: ${undelivered.map((e) => e.id).join(',')}`);
          const failed = undelivered.map((e) => byEvent.get(e.id)?.lastError).filter(Boolean);
          if (failed.length) problems.push(`errors ${[...new Set(failed)].join(',')}`);
          if (opts.webhook.received) {
            const got = opts.webhook.received().filter((r) => mineIds.has(r.eventId));
            const bad = got.filter((r) => !r.verified).length;
            const verifiedIds = new Set(got.filter((r) => r.verified).map((r) => r.eventId));
            const lack = mine.filter((e) => !verifiedIds.has(e.id));
            if (lack.length) problems.push(`receiver lacks a verified delivery of ${lack.length} events: ${lack.map((e) => e.id).join(',')}`);
            if (bad) problems.push(`${bad} deliveries failed signature verification`);
          }
          detail =
            problems.join('; ') ||
            `${delivered.length} of ${mine.length} events delivered${
              opts.webhook.received
                ? ', each verified by the local receiver under the new and the old key'
                : '. Your receiver answered 2xx; the doctor cannot see whether it checked the signature (use --listen to check signatures here)'
            }`;
          ok = problems.length === 0;
        } catch (err) {
          detail = errorText(err);
        }
        if (ok || now() >= deadline) break;
        // eslint-disable-next-line no-await-in-loop
        await sleep(pollMs);
      }
      settle('webhook_deliveries', ok ? 'pass' : 'fail', detail, t);
    } else {
      settle('webhook_deliveries', 'skip', 'no test webhook');
    }

    // ---- your own registered endpoints
    if (registered.length) {
      t = now();
      let lines: string[] = [];
      let worst: DoctorStatus = 'pass';
      let waiting = 0;
      do {
        if (waiting > 0) {
          // eslint-disable-next-line no-await-in-loop
          await sleep(pollMs);
        }
        lines = [];
        worst = 'pass';
        waiting = 0;
        for (const hook of registered) {
          // The events this endpoint subscribed to; an empty filter means every type.
          const expected = mine.filter((e) => hook.events.length === 0 || hook.events.includes(e.type));
          try {
            // eslint-disable-next-line no-await-in-loop
            const byEvent = await deliveriesFor(lic, hook.id, new Set(expected.map((e) => e.id)));
            const delivered = expected.filter((e) => byEvent.get(e.id)?.status === 'delivered').length;
            const abandoned = expected.filter((e) => byEvent.get(e.id)?.status === 'abandoned');
            const open = expected.filter((e) => byEvent.get(e.id)?.status !== 'delivered' && byEvent.get(e.id)?.status !== 'abandoned');
            waiting += open.length;
            const errs = [...new Set([...open, ...abandoned].map((e) => byEvent.get(e.id)?.lastError).filter(Boolean))];
            if (expected.length === 0) {
              lines.push(`${hook.id}: subscribes to none of this run's event types`);
              if (worst === 'pass') worst = 'warn';
            } else if (abandoned.length) {
              lines.push(`${hook.id}: ${delivered} of ${expected.length} delivered, ${abandoned.length} abandoned, errors ${errs.join(',') || '-'}`);
              worst = 'fail';
            } else if (open.length) {
              lines.push(`${hook.id}: ${delivered} of ${expected.length} delivered, ${open.length} not yet${errs.length ? ` (errors ${errs.join(',')})` : ''}`);
              if (worst !== 'fail') worst = 'fail';
            } else {
              lines.push(`${hook.id}: ${delivered} of ${expected.length} delivered`);
            }
          } catch (err) {
            lines.push(`${hook.id}: ${errorText(err)}`);
            worst = 'fail';
          }
        }
        // Keep waiting while some expected delivery is still open and none was abandoned.
      } while (waiting > 0 && !lines.some((l) => l.includes('abandoned')) && now() < deadline);
      settle('registered_deliveries', worst, lines.join('; '), t);
    } else {
      settle('registered_deliveries', 'skip', 'no registered endpoints');
    }

    // ---- receipts
    t = now();
    const done = [...latest.values()].find((r) => r.status === 'completed');
    if (!done) settle('receipts', 'fail', 'no completed renewal');
    else {
      try {
        const bytes = await lic.getReceiptPdf(done.id);
        let listed = false;
        let cur: string | undefined;
        for (let i = 0; i < 20 && !listed; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          const page = await lic.listReceipts({ mode: 'sandbox', limit: 50, cursor: cur });
          listed = page.data.some((r) => r.renewalId === done.id);
          if (!page.hasMore || !page.nextCursor) break;
          cur = page.nextCursor;
        }
        const pdf = looksLikePdf(bytes);
        settle('receipts', pdf && listed ? 'pass' : 'fail', `renewal ${done.id}: ${bytes.length} bytes${pdf ? '' : ' (not a PDF)'}, ${listed ? 'listed' : 'missing from the receipt list'}`, t);
      } catch (err) {
        settle('receipts', 'fail', errorText(err), t);
      }
    }

    // ---- report: off means the batch names no recipient
    t = now();
    try {
      const b = await lic.getBatch(batchId);
      if (reportOn) settle('report', 'skip', `report on: ${b.reportRecipientCount} recipients (confirm delivery out of band)`, t);
      else settle('report', b.reportRecipientCount === 0 ? 'pass' : 'fail', `batch names ${b.reportRecipientCount} report recipients`, t);
    } catch (err) {
      settle('report', 'fail', errorText(err), t);
    }
  }

  // ------------------------------------------------------------------ error paths

  async function errorPaths(npn: (ending: string) => string): Promise<void> {
    let t = now();
    try {
      const accepted = await lic.createLicensee({ mode: 'sandbox', licenseeType: 'individual', npn: '12AB' });
      // A regressed check made a real licensee: clean it up too.
      if (accepted?.id) extraLicenseeIds.push(accepted.id);
      settle('error_bad_npn', 'fail', 'a letter NPN was accepted', t);
    } catch (err) {
      const e = err as DeleganceError;
      settle('error_bad_npn', e?.statusCode === 400 && e.traceId ? 'pass' : 'fail', errorText(err), t);
    }

    t = now();
    try {
      const res = await lic.createLicensees([{ mode: 'sandbox', licenseeType: 'individual', npn: npn('1'), externalRef: `doctor-${runId}-dup` }]);
      const row = res.results[0];
      if (row && 'id' in row) {
        extraLicenseeIds.push(row.id);
        settle('error_duplicate', 'fail', `a second licensee with the same NPN was created (${row.id})`, t);
      } else {
        const codes = row && 'errors' in row ? row.errors.map((e) => e.code) : [];
        settle('error_duplicate', codes.some((c) => c.startsWith('duplicate_npn')) ? 'pass' : 'fail', `row error ${codes.join(',') || 'none'}`, t);
      }
    } catch (err) {
      settle('error_duplicate', 'fail', errorText(err), t);
    }

    t = now();
    const foreign = opts.foreignLicenseeId ?? randomUUID();
    try {
      await lic.getLicensee(foreign);
      settle('error_not_found', 'fail', `licensee ${foreign} was readable`, t);
    } catch (err) {
      const e = err as DeleganceError;
      settle('error_not_found', e?.statusCode === 404 ? 'pass' : 'fail', `${opts.foreignLicenseeId ? 'another account id' : 'random id'}: ${errorText(err)}`, t);
    }

    t = now();
    try {
      const over = Array.from({ length: LICENSING_MAX_BULK + 1 }, (_, i) => ({ mode: 'sandbox', licenseeType: 'individual', npn: `9${String(i).padStart(6, '0')}` }));
      const res = await http.request<{ data?: BulkLicenseeResponse }>({
        method: 'POST',
        path: '/api/v1/licensing/licensees',
        body: { licensees: over },
        headers: { 'Idempotency-Key': randomUUID() },
      });
      // A regressed limit wrote up to 501 sandbox licensees: track every one for cleanup.
      for (const row of res?.data?.results ?? []) {
        if (row && 'id' in row && row.id) extraLicenseeIds.push(row.id);
      }
      settle('error_over_limit', 'fail', `${LICENSING_MAX_BULK + 1} rows were accepted`, t);
    } catch (err) {
      const e = err as DeleganceError;
      settle('error_over_limit', e?.statusCode === 400 ? 'pass' : 'fail', `${errorText(err)}. The 24 hour caps (licensee writes, renewals) answer 429 with Retry-After and are not spent here`, t);
    }

    t = now();
    try {
      const key = randomUUID();
      const body: CreateLicenseeInput = { mode: 'sandbox', licenseeType: 'individual', npn: npn('3'), externalRef: `doctor-${runId}-idem` };
      const first = await lic.createLicensee(body, { idempotencyKey: key });
      extraLicenseeIds.push(first.id);
      const again = await lic.createLicensee(body, { idempotencyKey: key });
      // A broken replay or reuse check is exactly what makes a new licensee: clean it up too.
      if (again.id !== first.id) extraLicenseeIds.push(again.id);
      let reuse = 'accepted';
      try {
        const other = await lic.createLicensee({ ...body, externalRef: `doctor-${runId}-idem2` }, { idempotencyKey: key });
        if (other?.id && other.id !== first.id && other.id !== again.id) extraLicenseeIds.push(other.id);
      } catch (err) {
        const e = err as DeleganceError;
        reuse = e?.statusCode === 422 ? 'refused 422' : errorText(err);
      }
      const ok = again.id === first.id && reuse === 'refused 422';
      settle('error_idempotency', ok ? 'pass' : 'fail', `replay ${again.id === first.id ? 'returned the same licensee' : `made ${again.id}`}; a different body on the same key ${reuse}`, t);
    } catch (err) {
      settle('error_idempotency', 'fail', errorText(err), t);
    }
  }

  // ------------------------------------------------------------------ cleanup

  async function cleanup(): Promise<void> {
    if (opts.keep) {
      settle('cleanup', 'skip', 'kept on request');
      return;
    }
    const t = now();
    const problems: string[] = [];
    if (webhookId) {
      try {
        await lic.deleteWebhook(webhookId);
      } catch (err) {
        problems.push(`webhook ${webhookId}: ${errorText(err)}`);
      }
    }
    for (const r of renewals.values()) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const cur = await lic.getRenewal(r.id);
        // eslint-disable-next-line no-await-in-loop
        if (!isTerminal(cur.status)) await lic.cancelRenewal(r.id);
      } catch (err) {
        problems.push(`renewal ${r.id}: ${errorText(err)}`);
      }
    }
    const toDelete = [...new Set([...licenseeIds, ...extraLicenseeIds].filter(Boolean))];
    for (const id of toDelete) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await lic.deleteLicensee(id);
      } catch (err) {
        problems.push(`licensee ${id}: ${errorText(err)}`);
      }
    }
    settle('cleanup', problems.length ? 'fail' : 'pass', problems.join('; ') || `${webhookId ? 'webhook deleted, ' : ''}${toDelete.length} licensees soft-deleted`, t);
  }
}
