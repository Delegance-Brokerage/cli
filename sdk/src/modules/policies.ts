/**
 * Policies Module
 * 
 * Handles insurance policy management.
 */

import { randomUUID } from 'crypto';
import { HttpClient } from '../utils/http';
import { NotFoundError, ValidationError } from '../types';

export interface Policy {
  id: string;
  name: string;
  carrier: string;
  policyNumber?: string;
  policyType?: string;
  premium?: number;
  deductible?: number;
  aggregateLimit?: number;
  occurrenceLimit?: number;
  effectiveDate?: string;
  expiryDate?: string;
  naicCode?: string;
  amBestRating?: string;
  sourceDocuments?: string[];
  coverageDetails?: Record<string, unknown>;
  exclusions?: string[];
  endorsements?: string[];
  additionalInsureds?: Array<{ name: string; relationship?: string }>;
  createdAt: string;
  updatedAt?: string;
  isActive: boolean;
  daysUntilExpiry?: number | null;
  status?: 'active' | 'expiring_soon' | 'expired';
}

export interface PolicyCoverage {
  id: string;
  coverageType: string;
  limit?: number;
  deductible?: number;
  description?: string;
}

export interface GetPolicyResponse {
  success: boolean;
  policy: Policy;
  coverages: PolicyCoverage[];
  traceId: string;
}

export interface ListPoliciesOptions {
  /** Filter by status: active, expired, all */
  status?: 'active' | 'expired' | 'all';
  
  /** Filter policies expiring within N days */
  expiringDays?: number;
  
  /** Filter by policy type */
  policyType?: string;
  
  /** Maximum results (default: 100) */
  limit?: number;
}

export interface ListPoliciesResponse {
  success: boolean;
  policies: Policy[];
  count: number;
  traceId: string;
}

export type CancellationReason = 'replaced' | 'business_closed' | 'sold' | 'not_needed' | 'other';

export interface CancellationRequestInput {
  /** YYYY-MM-DD; coverage ends at 12:01 AM that day. */
  requestedEffectiveDate: string;
  reason: CancellationReason;
  /** Required when reason is 'replaced'. */
  replacementPolicyId?: string;
}

export interface CancellationSignInput {
  signerName: string;
  signerTitle: string;
  /** The signer attests they may bind the named insured. Must be true. */
  attestAuthority: true;
  /** From the 202 that emailed the code. Omit both to (re)send a code. */
  stepUpId?: string;
  /** The 6-digit code from the email. */
  code?: string;
}

/** 202: a code went to the signer's email. 200: signed. */
export type CancellationSignResult =
  | { stepUpRequired: true; stepUpId: string; action: 'sign'; channel: 'email'; sentTo: string; expiresAt: string | null; requestId: string }
  | { status: 'signed'; requestId: string };

export interface CancellationStatus {
  id: string;
  policyId?: string;
  status: string;
  requestedEffectiveDate: string;
  reason: string;
  /** Claims-made continuity verdict: 'continuous', 'prior_acts_gap', 'unknown', ... */
  continuity: string;
  confirmedEffectiveDate?: string | null;
  confirmationNumber?: string | null;
  updatedAt?: string;
}

/**
 * Live carrier reads of a policy placed straight with a connected carrier.
 * A policy with no such connection answers 404 (reason not_carrier_serviced);
 * no carrier connection right now answers 503 (carrier_unavailable).
 */
export interface CarrierPolicyStatus {
  carrierName: string;
  policyNumber: string;
  status: {
    /** active | cancelled | cancelled_from_start | expired | future_dated | pending | unknown */
    code: string;
    /** Plain words: Active, Cancelled, Cancelled from the start, Expired, Starts 01/01/2027. */
    label: string;
  };
  effectiveDate: string | null;
  expirationDate: string | null;
  cancelDate: string | null;
  reinstatementDate: string | null;
  checkedAt: string;
}

export interface CarrierDocument {
  documentId: string;
  documentType: string | null;
  createdOn: string | null;
}

export interface CarrierDocumentList {
  carrierName: string;
  policyNumber: string;
  documents: CarrierDocument[];
  /** False while the carrier download is not available; stored copies are in documents.list(). */
  downloadAvailable: boolean;
  note: string | null;
}

export interface PaymentPlan {
  planId: string | null;
  description: string | null;
  installments: number | null;
  downPayment: number | null;
  downPaymentPercent: number | null;
  amountDue: number | null;
}

export interface PaymentPlanList {
  carrierName: string;
  policyNumber: string;
  currentPlan: PaymentPlan | null;
  availablePlans: PaymentPlan[];
  note: string | null;
}

export interface CarrierPayment {
  paymentId: string;
  paidOn: string | null;
  amount: string | null;
  processingFee: string | null;
  totalCharged: string | null;
  /** Plain words: Paid, Processing, Payment failed, Refunded, Unknown. */
  status: string;
  method: string | null;
}

export interface CarrierPaymentList {
  carrierName: string;
  policyNumber: string;
  payments: CarrierPayment[];
}

/** Letters, digits, dot, underscore, dash; never empty, never a dot pair. */
const PAYMENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function idSegment(id: string, what: string): string {
  if (typeof id !== 'string' || id.trim() === '' || id === '.' || id === '..') {
    throw new ValidationError(`${what} must be a non-empty id`);
  }
  return encodeURIComponent(id);
}

function paymentSegment(id: string): string {
  if (typeof id !== 'string' || !PAYMENT_ID_RE.test(id) || id.includes('..')) {
    throw new ValidationError('paymentId may hold letters, digits, dots, dashes and underscores only');
  }
  return encodeURIComponent(id);
}

export class PoliciesModule {
  constructor(private http: HttpClient) {}

  /**
   * List policies for the company
   * 
   * @example
   * ```typescript
   * // List all active policies
   * const { policies } = await client.policies.list({ status: 'active' });
   * 
   * // List policies expiring in 30 days
   * const { policies: expiring } = await client.policies.list({ expiringDays: 30 });
   * ```
   */
  async list(options: ListPoliciesOptions = {}): Promise<ListPoliciesResponse> {
    const params = new URLSearchParams();
    if (options.status && options.status !== 'all') params.set('status', options.status);
    if (options.expiringDays) params.set('expiring', String(options.expiringDays));
    if (options.policyType) params.set('type', options.policyType);
    if (options.limit) params.set('limit', String(options.limit));
    
    const query = params.toString();
    const path = query ? `/api/v1/policies?${query}` : '/api/v1/policies';
    
    return this.http.request<ListPoliciesResponse>({
      method: 'GET',
      path,
    });
  }

  /**
   * Get policies expiring soon
   * 
   * @param days - Number of days to look ahead (default: 30)
   */
  async getExpiring(days: number = 30): Promise<ListPoliciesResponse> {
    return this.list({ expiringDays: days, status: 'active' });
  }

  /**
   * Get a single policy by ID with full details
   * 
   * @example
   * ```typescript
   * const { policy, coverages } = await client.policies.get('policy-uuid');
   * console.log(`${policy.carrier} - ${policy.policyType}`);
   * console.log(`Coverages: ${coverages.length}`);
   * ```
   */
  async get(policyId: string): Promise<{ policy: Policy; coverages: PolicyCoverage[] } | null> {
    try {
      const response = await this.http.request<GetPolicyResponse>({
        method: 'GET',
        path: `/api/v1/policies/${policyId}`,
      });
      
      return {
        policy: response.policy,
        coverages: response.coverages || []
      };
    } catch (error) {
      // Return null for 404s, throw other errors
      if (error instanceof NotFoundError) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Ask to cancel a policy. The request waits for the insured's signature,
   * collected at `signatureUrl` by an owner or admin; a broker reviews the
   * claims-made continuity check before anything reaches the carrier.
   */
  async requestCancellation(
    policyId: string,
    input: CancellationRequestInput,
    opts: { idempotencyKey?: string } = {},
  ): Promise<{ request: CancellationStatus; signatureUrl: string; signEndpoint?: string }> {
    return this.http.request<{ request: CancellationStatus; signatureUrl: string; signEndpoint?: string }>({
      method: 'POST',
      path: `/api/v1/policies/${encodeURIComponent(policyId)}/cancellation`,
      body: input,
      headers: { 'Idempotency-Key': opts.idempotencyKey ?? randomUUID() },
    });
  }

  /**
   * Sign a cancellation request as an owner or admin. Signing needs a step-up
   * code: call once without `code` to email it (202 with `stepUpId`), then
   * again with `stepUpId` and `code`.
   */
  async signCancellation(
    requestId: string,
    input: CancellationSignInput,
    opts: { idempotencyKey?: string } = {},
  ): Promise<CancellationSignResult> {
    return this.http.request<CancellationSignResult>({
      method: 'POST',
      path: `/api/v1/policy-cancellations/${encodeURIComponent(requestId)}/sign`,
      body: input,
      headers: { 'Idempotency-Key': opts.idempotencyKey ?? randomUUID() },
    });
  }

  /**
   * The policy's live status at the carrier, in plain words. Only for a
   * policy placed with a connected carrier (404 not_carrier_serviced otherwise).
   */
  async getCarrierStatus(policyId: string): Promise<CarrierPolicyStatus> {
    return this.carrierRead<CarrierPolicyStatus>(policyId, 'carrier-status');
  }

  /** The documents the carrier holds for the policy (a list; see downloadAvailable). */
  async listCarrierDocuments(policyId: string): Promise<CarrierDocumentList> {
    return this.carrierRead<CarrierDocumentList>(policyId, 'carrier-documents');
  }

  /** The payment plan on the policy and the plans the carrier offers. */
  async getPaymentPlans(policyId: string): Promise<PaymentPlanList> {
    return this.carrierRead<PaymentPlanList>(policyId, 'payment-plans');
  }

  /** Payments the carrier recorded on the policy. Needs a key with a person behind it. */
  async listCarrierPayments(policyId: string): Promise<CarrierPaymentList> {
    return this.carrierRead<CarrierPaymentList>(policyId, 'payments');
  }

  /** The carrier's receipt PDF for one payment, as bytes. Needs a key with a person behind it. */
  async getPaymentReceiptPdf(policyId: string, paymentId: string): Promise<Uint8Array> {
    return this.http.requestBytes({
      path: `/api/v1/policies/${idSegment(policyId, 'policyId')}/payments/${paymentSegment(paymentId)}/receipt`,
      accept: 'application/pdf',
    });
  }

  private async carrierRead<T>(policyId: string, leaf: string): Promise<T> {
    const res = await this.http.request<{ data: T }>({
      method: 'GET',
      path: `/api/v1/policies/${idSegment(policyId, 'policyId')}/${leaf}`,
    });
    return res.data;
  }

  /** One cancellation request's status. */
  async getCancellation(requestId: string): Promise<CancellationStatus> {
    const res = await this.http.request<{ request: CancellationStatus }>({
      method: 'GET',
      path: `/api/v1/policy-cancellations/${encodeURIComponent(requestId)}`,
    });
    return res.request;
  }
}
