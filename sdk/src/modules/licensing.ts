/**
 * Licensing Module
 *
 * The licensing renewal partner API: register licensees, check what blocks
 * each one, queue NIPR renewals under a fee cap you authorize, follow them by
 * polling, webhooks or the event feed, and download receipts.
 *
 * Needs an API key with the `licensing:read` scope for reads and
 * `licensing:write` for writes, on an account set up for licensing. Sandbox
 * mode (the default) files nothing and charges nothing.
 *
 * Never send an SSN, FEIN, date of birth, password, card or bank number: the
 * server refuses any request that carries one.
 */

import { randomUUID } from 'crypto';
import { HttpClient } from '../utils/http';
import { ValidationError } from '../types';
import { runLicensingDoctor, type DoctorOptions, type DoctorReport } from './licensing-doctor';

// ============================================
// Vocabulary
// ============================================

export type LicensingMode = 'sandbox' | 'live';
export type LicenseeType = 'individual' | 'business';
export type LicenseLine =
  | 'life'
  | 'accident_health'
  | 'property'
  | 'casualty'
  | 'personal_lines'
  | 'variable_life_annuity'
  | 'surplus_lines'
  | 'title'
  | 'crop'
  | 'credit'
  | 'travel'
  | 'limited_lines'
  | 'public_adjuster'
  | 'other';
/**
 * Licensing API 2.0.0 status vocabulary. pending_approval: queued for
 * Delegance approval before filing. in_flight: filing, payment submitted, or a
 * hold we are working (`note` says where it stands). action_needed: only
 * something you can supply (`actionNeeded` names the field and route).
 * completed: with `receiptUrl`. canceled: only after your cancel call.
 */
export type RenewalStatus = 'pending_approval' | 'in_flight' | 'action_needed' | 'completed' | 'canceled';
/** Progress inside the status; null while we work a hold. */
export type RenewalStep =
  | 'queued'
  | 'identified'
  | 'products_selected'
  | 'fees_reviewed'
  | 'payment_submitted'
  | 'confirmation_captured'
  | 'completed'
  | 'canceled';
/** `fail` shows one in_flight step with the NIPR hold note, then completes. */
export type SandboxScenario = 'complete' | 'fee_above_cap' | 'fail';
export type LicensingEventType =
  | 'renewal.pending_approval'
  | 'renewal.in_flight'
  | 'renewal.action_needed'
  | 'renewal.completed'
  | 'renewal.canceled'
  | 'batch.completed';
/** Audit types: in the event feed and GET /audit only, never sent to a webhook. */
export type LicensingAuditEventType =
  | 'licensee.created'
  | 'licensee.updated'
  | 'licensee.deleted'
  | 'webhook.created'
  | 'webhook.rotated'
  | 'webhook.deleted'
  | 'renewal.fee_approved';
export type LicensingFeedEventType = LicensingEventType | LicensingAuditEventType;
export type WebhookDeliveryStatus = 'pending' | 'delivered' | 'abandoned';
export type ReadinessBlockerCode =
  | 'missing_field'
  | 'invalid_field'
  | 'attestation_missing'
  | 'attestation_incomplete'
  | 'attestation_stale'
  | 'attestation_version_behind'
  | 'consent_missing'
  | 'consent_version_behind'
  | 'attestation_signature_mismatch'
  | 'submitter_credentials_missing'
  | 'identity_vault_missing'
  | 'producer_authorization_missing'
  | 'billing_not_set_up'
  | 'identity_vault_missing'
  | 'live_filing_not_open';

/** POST /licensees/{id}/identity-link: when and to which masked address the link went. */
export interface IdentityLinkSent {
  sentAt: string;
  expiresAt: string;
  /** e.g. `p***@example.com`. */
  emailHint: string;
}

/**
 * The authorization statement version the server accepts on POST /renewals
 * (and on licensee consent). A new statement text bumps it.
 */
export const LICENSING_STATEMENT_VERSION = '2026-11-05.v1';

/**
 * The attestation detail contract the server accepts as `detailVersion`. An
 * answer set without it reads `attestation_version_behind`. A yes on one of
 * LICENSING_STRUCTURED_DETAIL_SLUGS carries a structured detail with the
 * date, jurisdiction and disposition that question's NIPR screen asks for.
 */
export const LICENSING_ATTESTATION_DETAIL_VERSION = '2026-11-10.v1';

/** Court, agency and bankruptcy questions: a yes needs a structured detail, not only an explanation. */
export const LICENSING_STRUCTURED_DETAIL_SLUGS = [
  'criminal_conviction',
  'pending_criminal_charge',
  'military_offense',
  'regulatory_admin_action',
  'admin_proceeding_any_license',
  'license_refused_suspended_revoked',
  'civil_judgment_fraud_financial',
  'bankruptcy',
  'unsatisfied_judgment_lien',
] as const;

/** Licensees per bulk create and per renewal batch. */
export const LICENSING_MAX_BULK = 500;

/** The attestation question set the server accepts as `questionSetVersion`. */
export const LICENSING_QUESTION_SET_VERSION = '2026-10-30.v2';

/** Every attestation question slug, in the order NIPR asks them. A complete answer set answers each one. */
export const LICENSING_ATTESTATION_SLUGS = [
  'criminal_conviction',
  'pending_criminal_charge',
  'regulatory_admin_action',
  'license_refused_suspended_revoked',
  'appointment_terminated_for_cause',
  'civil_judgment_fraud_financial',
  'child_support_delinquent',
  'tax_lien_unpaid',
  'bankruptcy',
  'business_or_name_change',
  'eo_coverage_lapse',
  'unsatisfied_judgment_lien',
  'military_offense',
  'admin_proceeding_any_license',
  'overdue_monies_or_bankruptcy_since_renewal',
  'delinquent_tax_notice_since_renewal',
] as const;

// ============================================
// Inputs
// ============================================

export interface AttestationDetail {
  explanation: string;
  incident_date?: string;
  jurisdiction?: string;
  disposition?: string;
  current_status?: string;
  amount_cents?: number;
  carrier_name?: string;
  reason?: string;
}

export interface AttestationAnswer {
  answer: 'yes' | 'no';
  /** Required on a yes. */
  detail?: string | AttestationDetail | null;
}

export interface AttestationInput {
  questionSetVersion: string;
  /** LICENSING_ATTESTATION_DETAIL_VERSION; readiness reports attestation_version_behind without it. */
  detailVersion?: string;
  /** Keyed by question slug. */
  answers: Record<string, AttestationAnswer>;
}

/** A business licensee's designated responsible licensed producer (NIPR's DRP screen). Never their SSN. */
export interface DesignatedProducer {
  firstName: string;
  lastName: string;
  /** 1 to 10 digits. */
  npn: string;
}

/** NIPR's Biographic Data yes/no questions. `usCitizen` is asked of an individual only. */
export interface BiographicAnswers {
  usCitizen?: boolean;
  financialInstitutionAffiliated?: boolean;
}

export interface AttestationSigned {
  signerName: string;
  signerEmail: string;
  relationship: 'self' | 'delegate';
  /** ISO 8601 with an offset. */
  signedAt: string;
  /** Required when relationship is `delegate`. */
  delegationStatement?: string;
  /**
   * Optional: SHA-256 hex of the canonical answer set you signed (JSON of
   * { questionSetVersion, answers }, object keys sorted at every depth, no
   * whitespace). The server always stores its own; a value that differs is
   * refused. See GET /licensees/{id}/attestations.
   */
  answerSetSha256?: string;
}

export interface ConsentInput {
  signerName: string;
  signerEmail: string;
  /** ISO 8601 with an offset. */
  acceptedAt: string;
  statementVersion: string;
}

/**
 * One licensee. Only licenseeType and npn are required; readiness() reports
 * what is still missing. attestation and attestationSigned travel together.
 */
export interface CreateLicenseeInput {
  /** Default `sandbox`. */
  mode?: LicensingMode;
  /** Your own id for this licensee, unique per mode. */
  externalRef?: string;
  licenseeType: LicenseeType;
  firstName?: string;
  lastName?: string;
  businessName?: string;
  /** National Producer Number, 1 to 10 digits. */
  npn: string;
  /** Two-letter USPS code. */
  residentState?: string;
  renewStates?: string[];
  licenseLines?: LicenseLine[];
  contactEmail?: string;
  attestation?: AttestationInput;
  attestationSigned?: AttestationSigned;
  consent?: ConsentInput;
  defaultFeeCapCents?: number;
  /** Business licensees: required for readiness. */
  designatedProducer?: DesignatedProducer;
  biographic?: BiographicAnswers;
  /** The licensee's answer to a state's email-communications consent question; required when renewing WA. */
  communicationsConsent?: boolean;
}

/** Any create field except mode and npn, which identify the licensee. */
export type UpdateLicenseeInput = Partial<Omit<CreateLicenseeInput, 'mode' | 'npn'>>;

export interface CreateLicenseesOptions extends IdempotencyOptions {
  /** `error` (default) reports a duplicate NPN on its row; `update` patches it. */
  onConflict?: 'error' | 'update';
}

export interface IdempotencyOptions {
  /** Defaults to a fresh UUID per call; the SDK's own retries reuse it. */
  idempotencyKey?: string;
}

export interface PageOptions {
  limit?: number;
  cursor?: string;
}

export interface ListLicenseesOptions extends PageOptions {
  mode?: LicensingMode;
  externalRef?: string;
}

export interface ListRenewalsOptions extends PageOptions {
  status?: RenewalStatus;
  batchId?: string;
  mode?: LicensingMode;
}

export interface ListReceiptsOptions extends PageOptions {
  mode?: LicensingMode;
}

export interface QueueRenewalsInput {
  /** Default `sandbox`. */
  mode?: LicensingMode;
  /** 1 to 500 licensee ids. */
  licenseeIds: string[];
  authorization: {
    authorizedByName: string;
    authorizedByEmail: string;
    /** The batch fee cap in cents; each licensee's defaultFeeCapCents applies when absent. */
    feeCapCents?: number;
    /** Must equal LICENSING_STATEMENT_VERSION. */
    statementVersion: string;
  };
  /** Owner or admin members of your account; empty means all of them. At most 5. */
  reportEmails?: string[];
  /**
   * Sandbox only. `scenario` is the outcome to simulate. `report: false`
   * sends no batch report and leaves the batch out of the daily digest, so a
   * test batch mails no one; the doctor self-check always sets it.
   */
  sandbox?: { scenario?: SandboxScenario; report?: boolean };
}

export interface CreateWebhookInput {
  /** A public https URL. */
  url: string;
  /** Event types to receive; every type when absent. */
  events?: LicensingEventType[];
}

export interface ListEventsOptions {
  /** The last seq you processed; 0 for the start. */
  after?: number;
  /** 1 to 500, default 100. */
  limit?: number;
}

// ============================================
// Responses
// ============================================

export interface Page<T> {
  data: T[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface Licensee {
  id: string;
  mode: LicensingMode;
  externalRef: string | null;
  licenseeType: LicenseeType;
  firstName: string | null;
  lastName: string | null;
  businessName: string | null;
  npn: string;
  residentState: string | null;
  renewStates: string[];
  licenseLines: string[];
  contactEmail: string | null;
  /** Never the answers or their detail text. */
  attestation: {
    questionSetVersion: string;
    detailVersion: string | null;
    attestedAt: string | null;
    complete: boolean;
  } | null;
  consent: { statementVersion: string; acceptedAt: string } | null;
  defaultFeeCapCents: number | null;
  designatedProducer: DesignatedProducer | null;
  biographic: { usCitizen: boolean | null; financialInstitutionAffiliated: boolean | null } | null;
  communicationsConsent: boolean | null;
  /** True once the licensee saved their SSN last 4 and date of birth on the hosted page. Never the values. */
  identityVaulted: boolean;
  identityVaultedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type BulkLicenseeResult =
  | { index: number; id: string; action: 'created' | 'updated' }
  | { index: number; errors: Array<{ field: string; code: 'invalid_field' | 'duplicate_npn' | 'duplicate_external_ref'; message: string }> };

export interface BulkLicenseeResponse {
  results: BulkLicenseeResult[];
  created: number;
  updated: number;
  failed: number;
}

export interface PdbLicense {
  state: string;
  licenseNumber: string | null;
  licenseType: string | null;
  lineOfAuthority: string | null;
  expirationDate: string | null;
}

export interface PdbLicenses {
  npn: string;
  source: 'nipr_pdb_report' | 'nipr_pdb_feed';
  /** When the stored license rows were written; null for a live feed answer. */
  asOf: string | null;
  /** The stored PDF: the day it was saved, a 15 minute link, and whether it is 30 days old or more. */
  report: { asOf: string; stale: boolean; url: string; expiresAt: string } | null;
  /** Today's refresh request, when there is one. */
  refresh: { requestId: string; state: 'pending' | 'done'; outcome: string | null } | null;
  licenses: PdbLicense[];
}

export interface PdbRefresh {
  npn: string;
  refreshRequested: boolean;
  requestId: string | null;
  reportAsOf: string | null;
}

export interface ReadinessBlocker {
  field: string;
  code: ReadinessBlockerCode;
  message: string;
}

export interface Readiness {
  licenseeId: string;
  ready: boolean;
  mode: LicensingMode;
  blockers: ReadinessBlocker[];
}

/** A renewal. No licensee name or NPN: join on licenseeId or externalRef. */
export interface Renewal {
  id: string;
  batchId: string;
  licenseeId: string;
  externalRef: string | null;
  mode: LicensingMode;
  status: RenewalStatus;
  step: RenewalStep | null;
  /** One plain sentence on where the renewal stands, or null. */
  note: string | null;
  states: string[];
  feeCents: number | null;
  feeCapCents: number | null;
  orderNumber: string | null;
  /** Set once completed: the receipt PDF route. */
  receiptUrl: string | null;
  /** Set only for action_needed: what to send, the request field, and the route. */
  actionNeeded: { code: string; message: string; field: string; action: string } | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface QueueRenewalsResult {
  batchId: string;
  renewals: Renewal[];
}

export interface Batch {
  id: string;
  mode: LicensingMode;
  scenario: SandboxScenario | null;
  renewalCount: number;
  counts: Partial<Record<RenewalStatus, number>>;
  reportRecipientCount: number;
  createdAt: string;
  finishedAt: string | null;
  renewals: Renewal[];
}

export interface Receipt {
  renewalId: string;
  batchId: string;
  licenseeId: string;
  externalRef: string | null;
  mode: LicensingMode;
  orderNumber: string;
  feeCents: number | null;
  states: string[];
  completedAt: string | null;
  receiptUrl: string;
}

/** A webhook endpoint. The signing key is never shown here. */
export interface WebhookEndpoint {
  id: string;
  url: string;
  events: LicensingEventType[];
  isActive: boolean;
  /** `failing` after 20 abandoned deliveries in a row, `deleted` after deleteWebhook. */
  disabledReason: string | null;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  /** While in the future, deliveries carry a second v1 signed with the previous key. */
  previousKeyValidUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

/** createWebhook and rotateWebhook: the signing key, shown this once. */
export interface CreatedWebhookEndpoint extends WebhookEndpoint {
  signingKey: string;
}

export interface WebhookDelivery {
  id: string;
  eventId: string;
  eventType: LicensingEventType | null;
  status: WebhookDeliveryStatus;
  attempts: number;
  lastStatusCode: number | null;
  /** timeout, network, http_<code>, ssrf_blocked, redirect, endpoint_inactive, endpoint_deleted. */
  lastError: string | null;
  lastDurationMs: number | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BatchSummary {
  id: string;
  mode: LicensingMode;
  renewalCount: number;
  counts: Partial<Record<RenewalStatus, number>>;
  createdAt: string;
  finishedAt: string | null;
}

/**
 * A webhook body, and one item of the event feed. A webhook only ever carries
 * a LicensingEventType; the feed also carries the audit types.
 */
export interface LicensingEvent {
  id: string;
  /** Feed position; pass the last one back as `after`. */
  seq: number;
  type: LicensingFeedEventType;
  createdAt: string;
  /** Null on webhook.* audit events. */
  mode: LicensingMode | null;
  /** Audit types: the key that acted and the traceId its response carried. */
  apiKeyId?: string | null;
  requestId?: string | null;
  data: {
    renewal?: Renewal;
    batch?: BatchSummary;
    licensee?: { id: string; externalRef: string | null };
    webhook?: { id: string };
    /** licensee.* events: field names, never values. */
    fields?: string[];
    attestationVersion?: number;
    feeCapCents?: number;
  };
}

/** One entry of GET /audit: ids and field names only. */
export interface AuditEntry {
  seq: number;
  id: string;
  type: LicensingFeedEventType;
  createdAt: string;
  mode: LicensingMode | null;
  /** Null for system steps (the sandbox clock) and unattributed writes. */
  apiKeyId: string | null;
  requestId: string | null;
  licenseeId: string | null;
  renewalId: string | null;
  batchId: string | null;
  webhookId: string | null;
  fields: string[];
  attestationVersion: number | null;
}

export interface AuditPage {
  data: AuditEntry[];
  /** Pass back as `after`. */
  nextAfter: number;
}

/** One attestation, signature or consent version of a licensee. Never answers, names or emails. */
export interface AttestationVersion {
  version: number;
  parts: Array<'attestation' | 'signature' | 'consent'>;
  questionSetVersion: string | null;
  answerSetSha256: string | null;
  signature: { relationship: string | null; signedAt: string | null } | null;
  consent: { statementVersion: string | null; acceptedAt: string | null } | null;
  attestedAt: string | null;
  consentedAt: string | null;
  apiKeyId: string | null;
  requestId: string | null;
  recordedAt: string;
}

export interface EventsPage {
  data: LicensingEvent[];
  /** Pass back as `after`. Equal to the request's `after` when nothing new arrived. */
  nextAfter: number;
}

interface Envelope<T> {
  success: boolean;
  data: T;
  traceId: string;
}

interface PageEnvelope<T> extends Envelope<T[]> {
  hasMore: boolean;
  nextCursor: string | null;
}

// ============================================
// Helpers
// ============================================

/**
 * One path segment for an id. encodeURIComponent covers `/`, `?` and `#`;
 * it leaves `.` alone, and fetch() resolves a bare `.` or `..` segment, so
 * those (and an empty id) are refused.
 */
function idSegment(id: string, what: string): string {
  if (typeof id !== 'string' || id === '' || id === '.' || id === '..') {
    throw new ValidationError(`${what} must be a non-empty id`);
  }
  return encodeURIComponent(id);
}

function withQuery(path: string, params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}

function positiveCents(value: number, what: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ValidationError(`${what} must be a positive whole number of cents`);
  }
}

const BASE = '/api/v1/licensing';

// ============================================
// Module
// ============================================

export class LicensingModule {
  constructor(private http: HttpClient) {}

  /**
   * Every write carries an Idempotency-Key. The server replays its first
   * answer for a repeated key, so the SDK may resend it after a timeout.
   */
  private async write<T>(
    method: 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body: unknown,
    opts: IdempotencyOptions = {}
  ): Promise<T> {
    const res = await this.http.request<Envelope<T>>({
      method,
      path,
      body,
      headers: { 'Idempotency-Key': opts.idempotencyKey ?? randomUUID() },
      idempotent: true,
    });
    return res.data;
  }

  private async read<T>(path: string): Promise<T> {
    const res = await this.http.request<Envelope<T>>({ method: 'GET', path });
    return res.data;
  }

  private async page<T>(path: string): Promise<Page<T>> {
    const res = await this.http.request<PageEnvelope<T>>({ method: 'GET', path });
    return { data: res.data, hasMore: res.hasMore, nextCursor: res.nextCursor ?? null };
  }

  // ---------------------------------------------------------------- licensees

  /**
   * Register one licensee.
   *
   * @example
   * ```typescript
   * const licensee = await client.licensing.createLicensee({
   *   licenseeType: 'individual',
   *   npn: '1234567',
   *   firstName: 'Pat',
   *   lastName: 'Example',
   *   residentState: 'TX',
   * });
   * ```
   */
  async createLicensee(input: CreateLicenseeInput, opts?: IdempotencyOptions): Promise<Licensee> {
    return this.write<Licensee>('POST', `${BASE}/licensees`, input, opts);
  }

  /** Register up to 500 licensees. Each row reports its id or its field errors. */
  async createLicensees(licensees: CreateLicenseeInput[], opts: CreateLicenseesOptions = {}): Promise<BulkLicenseeResponse> {
    if (!Array.isArray(licensees) || licensees.length === 0 || licensees.length > LICENSING_MAX_BULK) {
      throw new ValidationError(`Send 1 to ${LICENSING_MAX_BULK} licensees per call`);
    }
    return this.write<BulkLicenseeResponse>(
      'POST',
      `${BASE}/licensees`,
      { licensees, onConflict: opts.onConflict ?? 'error' },
      opts
    );
  }

  async listLicensees(opts: ListLicenseesOptions = {}): Promise<Page<Licensee>> {
    return this.page<Licensee>(
      withQuery(`${BASE}/licensees`, { mode: opts.mode, externalRef: opts.externalRef, limit: opts.limit, cursor: opts.cursor })
    );
  }

  async getLicensee(id: string): Promise<Licensee> {
    return this.read<Licensee>(`${BASE}/licensees/${idSegment(id, 'licenseeId')}`);
  }

  async updateLicensee(id: string, patch: UpdateLicenseeInput, opts?: IdempotencyOptions): Promise<Licensee> {
    return this.write<Licensee>('PATCH', `${BASE}/licensees/${idSegment(id, 'licenseeId')}`, patch, opts);
  }

  async deleteLicensee(id: string, opts?: IdempotencyOptions): Promise<{ id: string; deleted: true }> {
    return this.write<{ id: string; deleted: true }>('DELETE', `${BASE}/licensees/${idSegment(id, 'licenseeId')}`, undefined, opts);
  }

  /** What still blocks this licensee from a renewal. Empty blockers means ready. */
  async readiness(id: string): Promise<Readiness> {
    return this.read<Readiness>(`${BASE}/licensees/${idSegment(id, 'licenseeId')}/readiness`);
  }

 /**
   * Email a live individual licensee the one-time link where they enter their
   * SSN last 4 and date of birth for NIPR. The answer never carries the link,
   * and this SDK never takes those values.
   */
  async sendIdentityLink(id: string, opts?: IdempotencyOptions): Promise<IdentityLinkSent> {
    return this.write<IdentityLinkSent>('POST', `${BASE}/licensees/${idSegment(id, 'licenseeId')}/identity-link`, {}, opts);
  }

  /**
   * Email an owner or admin of your account the one-time link where they enter
   * your NIPR submitter details. Delegance pays the NIPR fees and bills you, so
   * the page asks for no payment details. With more than one owner or admin,
   * name the recipient. The answer never carries the link, and this SDK never
   * takes those values.
   */
  async sendSubmitterLink(input: { recipientEmail?: string } = {}, opts?: IdempotencyOptions): Promise<IdentityLinkSent> {
    const body = input.recipientEmail ? { recipientEmail: input.recipientEmail } : {};
    return this.write<IdentityLinkSent>('POST', `${BASE}/submitter-link`, body, opts);
  }

  // ---------------------------------------------------------------- PDB

  /**
   * A producer's licenses from NIPR's Producer Database, for an NPN your
   * account owns. For an own-NPN report, `report.url` is a 15 minute link to
   * the stored PDF and `report.stale` means it is 30 days old or more.
   *
   * @example
   * ```typescript
   * const pdb = await client.licensing.getPdbLicenses('21282686');
   * console.log(pdb.report?.asOf, pdb.licenses.length);
   * ```
   */
  async getPdbLicenses(npn: string): Promise<PdbLicenses> {
    return this.read<PdbLicenses>(`${BASE}/producers/${idSegment(npn, 'npn')}/pdb-licenses`);
  }

  /** Ask for a fresh own-NPN report. Nothing is requested while the stored one is under 30 days old. */
  async refreshPdb(npn: string, opts?: IdempotencyOptions): Promise<PdbRefresh> {
    return this.write<PdbRefresh>('POST', `${BASE}/producers/${idSegment(npn, 'npn')}/pdb-licenses`, undefined, opts);
  }
  /** The licensee's attestation, signature and consent versions, newest first. A deleted licensee still answers. */
  async listAttestationVersions(id: string, opts: PageOptions = {}): Promise<Page<AttestationVersion>> {
    return this.page<AttestationVersion>(
      withQuery(`${BASE}/licensees/${idSegment(id, 'licenseeId')}/attestations`, { limit: opts.limit, cursor: opts.cursor })
    );
  }

  // ---------------------------------------------------------------- renewals

  /**
   * Queue one renewal per licensee as one batch. A renewal pauses at
   * `action_needed` (fee_above_cap) when the NIPR fee is above the cap; approveFee() resumes it.
   *
   * @example
   * ```typescript
   * const { batchId, renewals } = await client.licensing.queueRenewals({
   *   licenseeIds: [licensee.id],
   *   authorization: {
   *     authorizedByName: 'Pat Example',
   *     authorizedByEmail: 'pat@example.com',
   *     feeCapCents: 50_000,
   *     statementVersion: LICENSING_STATEMENT_VERSION,
   *   },
   * });
   * ```
   */
  async queueRenewals(input: QueueRenewalsInput, opts?: IdempotencyOptions): Promise<QueueRenewalsResult> {
    if (!Array.isArray(input.licenseeIds) || input.licenseeIds.length === 0 || input.licenseeIds.length > LICENSING_MAX_BULK) {
      throw new ValidationError(`Send 1 to ${LICENSING_MAX_BULK} licensee ids per batch`);
    }
    return this.write<QueueRenewalsResult>('POST', `${BASE}/renewals`, input, opts);
  }

  async listRenewals(opts: ListRenewalsOptions = {}): Promise<Page<Renewal>> {
    return this.page<Renewal>(
      withQuery(`${BASE}/renewals`, {
        status: opts.status,
        batchId: opts.batchId,
        mode: opts.mode,
        limit: opts.limit,
        cursor: opts.cursor,
      })
    );
  }

  async getRenewal(id: string): Promise<Renewal> {
    return this.read<Renewal>(`${BASE}/renewals/${idSegment(id, 'renewalId')}`);
  }

  /** Resume a renewal whose action needed is fee_above_cap, with a higher fee cap. */
  async approveFee(id: string, feeCapCents: number, opts?: IdempotencyOptions): Promise<Renewal> {
    const path = `${BASE}/renewals/${idSegment(id, 'renewalId')}/approve-fee`;
    positiveCents(feeCapCents, 'feeCapCents');
    return this.write<Renewal>('POST', path, { feeCapCents }, opts);
  }

  async cancelRenewal(id: string, opts?: IdempotencyOptions): Promise<Renewal> {
    return this.write<Renewal>('POST', `${BASE}/renewals/${idSegment(id, 'renewalId')}/cancel`, undefined, opts);
  }

  async getBatch(id: string): Promise<Batch> {
    return this.read<Batch>(`${BASE}/batches/${idSegment(id, 'batchId')}`);
  }

  // ---------------------------------------------------------------- receipts

  async listReceipts(opts: ListReceiptsOptions = {}): Promise<Page<Receipt>> {
    return this.page<Receipt>(withQuery(`${BASE}/receipts`, { mode: opts.mode, limit: opts.limit, cursor: opts.cursor }));
  }

  /** The receipt PDF of a completed renewal, as bytes. */
  async getReceiptPdf(renewalId: string): Promise<Uint8Array> {
    return this.http.requestBytes({
      path: `${BASE}/renewals/${idSegment(renewalId, 'renewalId')}/receipt`,
      accept: 'application/pdf',
    });
  }

  // ---------------------------------------------------------------- webhooks

  /** Register an endpoint. Store `signingKey` now: it is never shown again. */
  async createWebhook(input: CreateWebhookInput, opts?: IdempotencyOptions): Promise<CreatedWebhookEndpoint> {
    return this.write<CreatedWebhookEndpoint>('POST', `${BASE}/webhooks`, input, opts);
  }

  async listWebhooks(opts: PageOptions = {}): Promise<Page<WebhookEndpoint>> {
    return this.page<WebhookEndpoint>(withQuery(`${BASE}/webhooks`, { limit: opts.limit, cursor: opts.cursor }));
  }

  async deleteWebhook(id: string, opts?: IdempotencyOptions): Promise<{ id: string; deleted: true }> {
    return this.write<{ id: string; deleted: true }>('DELETE', `${BASE}/webhooks/${idSegment(id, 'webhookId')}`, undefined, opts);
  }

  /**
   * A new signing key, shown once. The previous key keeps signing (a second
   * v1 in Delegance-Signature) for 24 hours.
   */
  async rotateWebhook(id: string, opts?: IdempotencyOptions): Promise<CreatedWebhookEndpoint> {
    return this.write<CreatedWebhookEndpoint>('POST', `${BASE}/webhooks/${idSegment(id, 'webhookId')}/rotate`, undefined, opts);
  }

  /** The delivery log of one endpoint, newest first. Never a body. */
  async listDeliveries(webhookId: string, opts: PageOptions = {}): Promise<Page<WebhookDelivery>> {
    return this.page<WebhookDelivery>(
      withQuery(`${BASE}/webhooks/${idSegment(webhookId, 'webhookId')}/deliveries`, { limit: opts.limit, cursor: opts.cursor })
    );
  }

  // ---------------------------------------------------------------- doctor

  /**
   * Self-check your integration: the whole sandbox flow and the error paths,
   * as a checklist. Sandbox only, and the test batch sends no report email.
   * Pass `webhook.url` to check deliveries and signatures at your receiver.
   */
  async doctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
    return runLicensingDoctor(this, this.http, opts);
  }

  // ---------------------------------------------------------------- events

  /** The catch-up feed: events after `after`, in seq order. Pass `nextAfter` back. */
  async listEvents(opts: ListEventsOptions = {}): Promise<EventsPage> {
    const res = await this.http.request<Envelope<LicensingEvent[]> & { nextAfter: number }>({
      method: 'GET',
      path: withQuery(`${BASE}/events`, { after: opts.after, limit: opts.limit }),
    });
    return { data: res.data, nextAfter: res.nextAfter };
  }

  // ---------------------------------------------------------------- audit

  /** Your account's audit trail after `after`, in seq order: who did what under which key. Pass `nextAfter` back. */
  async listAudit(opts: ListEventsOptions = {}): Promise<AuditPage> {
    const res = await this.http.request<Envelope<AuditEntry[]> & { nextAfter: number }>({
      method: 'GET',
      path: withQuery(`${BASE}/audit`, { after: opts.after, limit: opts.limit }),
    });
    return { data: res.data, nextAfter: res.nextAfter };
  }
}
