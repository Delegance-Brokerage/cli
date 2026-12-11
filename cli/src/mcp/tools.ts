/**
 * The stdio MCP server's tools (`delegance mcp`). Quote-tier tools call the
 * keyless API with this machine's install id, so an agent quotes with no API
 * key. Servicing tools need DELEGANCE_API_KEY (or a stored key) and answer
 * `api_key_required` without one. Every tool's tier comes from
 * STDIO_MCP_TOOL_TIERS in the shared table; a test fails on drift.
 *
 * The MCP server never touches the user's files. `quote_needs` tells the
 * calling agent what to look for; the agent reads its own environment, with
 * its user's permission, and passes structured answers back.
 */

import { DeleganceClient, DeleganceError, NotFoundError } from '@delegance/sdk';
import type { CreateLicenseeInput, LicensingMode, SandboxScenario } from '@delegance/sdk';
import {
  LICENSING_ATTESTATION_DETAIL_VERSION,
  LICENSING_STATEMENT_VERSION,
  LICENSING_STRUCTURED_DETAIL_SLUGS,
} from '../commands/licensing';
import { STDIO_MCP_TOOL_TIERS, keyRequiredError, type AccessTier } from '../access-tiers';
import { agentGuideData } from '../agent-guide';
import { getApiKey, getBaseUrl } from '../utils/config';
import { keylessPost, KeylessApiError } from '../utils/keyless';
import { keylessTierEnabled } from '../utils/keyless-status';
import { loadKeylessQuote, saveKeylessQuote } from '../utils/keyless-quotes';
import { CLI_CLIENT_HEADERS } from '../version';
import { ACTION_COMMANDS } from '../actions/catalog';
import { GENERATED_ACTIONS } from '../actions/schemas.generated';
import { WORKFLOWS } from '../workflows/definitions';
import { WorkflowError, failedStep } from '../workflows/engine';
import { runWorkflow } from '../commands/workflow';

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  tier: AccessTier;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<ToolResult>;
}

const ok = (data: Record<string, unknown>): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  structuredContent: data,
});

const fail = (error: Record<string, unknown>): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify({ error }, null, 2) }],
  structuredContent: { error },
  isError: true,
});

function apiError(err: unknown): ToolResult {
  if (err instanceof KeylessApiError) {
    return fail({ code: err.code, status: err.status, message: err.message, ...(err.body.missing ? { missing: err.body.missing } : {}), ...(err.body.limit ? { limit: err.body.limit, upgrade: err.body.upgrade } : {}), traceId: err.traceId });
  }
  if (err instanceof DeleganceError) {
    // The field path (never its value) and per-field details tell the agent what to fix.
    const body = err.body ?? {};
    return fail({
      code: err.code ?? err.reason ?? 'api_error',
      status: err.statusCode,
      message: err.message,
      ...(typeof body.field === 'string' ? { field: body.field } : {}),
      ...(Array.isArray(body.details) ? { details: body.details } : {}),
      ...(err.traceId ? { traceId: err.traceId } : {}),
    });
  }
  return fail({ code: 'error', message: err instanceof Error ? err.message : String(err) });
}

const str = { type: 'string' } as const;
const strArr = { type: 'array', items: { type: 'string' } } as const;
const MODE_SCHEMA = { type: 'string', enum: ['sandbox', 'live'], description: 'sandbox (default) files and charges nothing' } as const;
/** Every licensing tool says this: the API refuses these values, and an agent must never collect them. */
const LICENSING_PRIVACY_NOTE = 'Never send SSNs, FEINs or other tax ids, dates of birth, passwords (NIPR or any other), card or bank numbers: the API refuses them, and you must not ask the user for them.';
const COVERAGES_DESC = 'Coverage lines, e.g. ["general_liability", "workers_comp", "bop", "property", "cyber", "professional_liability", "commercial_auto", "umbrella", "management_liability"]. management_liability quotes D&O, EPL, fiduciary and crime together; executive_liability, employment_practices, fiduciary_liability and crime quote one part';
const RISK_SCHEMA = {
  type: 'object',
  properties: {
    coverages: { ...strArr, description: COVERAGES_DESC },
    state: { ...str, description: 'Two-letter state code, e.g. "TX"' },
    description: { ...str, description: 'One sentence on what the business does' },
    naics_code: { ...str, description: 'NAICS code, when known' },
    annual_revenue: { type: 'number' },
  },
  required: ['coverages', 'state'],
};
const AGENT_ANSWERS_SCHEMA = {
  type: 'array',
  description: 'Facts you found with your user\'s permission. Labelled agent-supplied and cited on the quote. Never tax ids, SSNs, dates of birth or license numbers.',
  items: {
    type: 'object',
    properties: {
      field: { ...str, description: 'Field name from quote_needs (e.g. annual_revenue) or intent:<name>' },
      value: { type: ['string', 'number', 'boolean'] },
      source: {
        type: 'object',
        properties: { kind: { type: 'string', enum: ['file', 'user', 'web', 'other'] }, name: str, page: str, excerpt: str },
        required: ['kind'],
      },
    },
    required: ['field', 'value', 'source'],
  },
};

const CAPABILITY_SCHEMA = {
  type: 'object',
  properties: {
    naics: { ...str, description: 'Six-digit NAICS code; leave out for a coverage-and-state answer' },
    state: { ...str, description: 'Two-letter state code, e.g. "NY"' },
    coverage: { ...str, description: 'Coverage, e.g. "gl", "wc", "bop", "cyber", "property", "auto", "umbrella", "professional", "bond", "flood"' },
    size: { type: 'string', enum: ['small', 'mid'] },
    employees: { type: 'number' },
    revenue: { type: 'number', description: 'Annual revenue in dollars' },
  },
  required: ['state', 'coverage'],
};

/** The check body: the same fields the HTTP route and `delegance check` send. */
export function capabilityBody(a: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { state: a.state, coverage: a.coverage };
  for (const k of ['naics', 'size', 'employees', 'revenue']) if (a[k] !== undefined && a[k] !== null && a[k] !== '') out[k] = a[k];
  return out;
}

function riskBody(a: Record<string, unknown>): Record<string, unknown> {
  return {
    coverages: a.coverages,
    state: a.state,
    ...(a.description ? { description: a.description } : {}),
    ...(a.naics_code ? { naicsCode: a.naics_code } : {}),
    ...(typeof a.annual_revenue === 'number' ? { annualRevenue: a.annual_revenue } : {}),
  };
}

function keyedClient(): DeleganceClient | null {
  const apiKey = getApiKey();
  return apiKey ? new DeleganceClient({ apiKey, baseUrl: getBaseUrl(), headers: CLI_CLIENT_HEADERS }) : null;
}

/** The refusal says quotes are free only when the server's keyless tier answered on. */
async function needKey(tool: string): Promise<ToolResult> {
  const r = keyRequiredError('servicing', `The ${tool} tool`, { npx: true, keylessQuotes: await keylessTierEnabled() });
  return fail({ code: r.code, message: r.message, fix: r.command, docs: r.docs });
}

export const STDIO_TOOLS: ToolDef[] = [
  {
    name: 'delegance_agent_guide',
    title: 'How to use Delegance',
    description: 'Read first. How to quote business insurance with these tools: no API key for quotes, what to gather, limits.',
    tier: 'none',
    inputSchema: { type: 'object', properties: {} },
    run: async () => ok(agentGuideData()),
  },
  {
    name: 'check_appetite',
    title: 'Check carrier appetite',
    description: 'Which instant-quote carriers will write this business, per coverage line. No API key. Files nothing.',
    tier: 'quote',
    inputSchema: RISK_SCHEMA,
    run: async (a) => {
      try { return ok(await keylessPost('appetite', riskBody(a))); } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'check_capability',
    title: 'Check placement capability',
    description:
      'Whether Delegance can quote a business instantly online, place it through a licensed broker, or not at all, '
      + 'for a NAICS class, state and coverage, with the next call to make. Names no carrier. No API key. Files nothing.',
    tier: 'quote',
    inputSchema: CAPABILITY_SCHEMA,
    run: async (a) => {
      try { return ok(await keylessPost('capabilities/check', capabilityBody(a))); } catch (e) {
        if (e instanceof KeylessApiError && e.status === 404) return fail({ code: 'capability_catalog_unavailable', status: 404, message: 'The capability catalog is not available right now.' });
        return apiError(e);
      }
    },
  },
  {
    name: 'quote_needs',
    title: 'What a quote needs',
    description:
      'The open questions for a quote and the documents that answer them (dec pages, loss runs, SOV, payroll or WC audit, '
      + 'vehicle schedule, contracts with insurance requirements), with likely file names, keywords and what to extract. '
      + 'Ask your user before you read any private file. No API key.',
    tier: 'quote',
    inputSchema: { type: 'object', properties: { coverages: { ...strArr, description: COVERAGES_DESC }, held: { ...strArr, description: 'Fields you already have' } }, required: ['coverages'] },
    run: async (a) => {
      try { return ok(await keylessPost('quotes/needs', { coverages: a.coverages, held: a.held ?? [] })); } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'indicative_quote',
    title: 'Indicative quote',
    description: 'Appetite plus an indicative premium range from comparable priced quotes. Not an offer, never bindable. No API key.',
    tier: 'quote',
    inputSchema: RISK_SCHEMA,
    run: async (a) => {
      try { return ok(await keylessPost('indicative', riskBody(a))); } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'start_quote',
    title: 'Start a real carrier quote',
    description:
      'Start a real instant quote with carriers (CoverForce markets). Returns quoteId and the carriers\' questions, prefilled '
      + 'from agent_answers. Files nothing until submit_quote_answers. No API key.',
    tier: 'quote',
    inputSchema: {
      type: 'object',
      properties: {
        coverages: { ...strArr, description: COVERAGES_DESC },
        business: {
          type: 'object',
          properties: {
            name: str, description: str, employees: { ...str, description: '0, 1, 2-10, 11-25, 26-50, 51-100, 100-499, 500+' },
            revenue: { type: 'number' }, payroll: { type: 'number' }, phone: str, email: str, website: str,
            address: { type: 'object', properties: { street: str, city: str, state: str, zip: str }, required: ['street', 'city', 'state', 'zip'] },
          },
        },
        agent_answers: AGENT_ANSWERS_SCHEMA,
      },
      required: ['coverages', 'business'],
    },
    run: async (a) => {
      try {
        const data = await keylessPost<Record<string, unknown>>('quotes', { coverages: a.coverages, business: a.business, agentAnswers: a.agent_answers });
        const { quoteToken, ...rest } = data;
        const business = (a.business ?? {}) as Record<string, any>;
        if (typeof rest.quoteId === 'string' && typeof quoteToken === 'string') {
          saveKeylessQuote({
            quoteId: rest.quoteId,
            quoteToken,
            coverages: (a.coverages as string[]) ?? [],
            business: {
              name: business.name, description: business.description, employees: business.employees,
              street: business.address?.street, city: business.address?.city, state: business.address?.state, zip: business.address?.zip,
              phone: business.phone, email: business.email, website: business.website,
            },
            createdAt: new Date().toISOString(),
          });
        }
        // The token stays on this machine; the model works with quoteId.
        return ok(rest);
      } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'submit_quote_answers',
    title: 'Submit quote answers',
    description: 'File the answers to the carriers\' questions for a quote from start_quote. Real carrier filing. No API key.',
    tier: 'quote',
    inputSchema: { type: 'object', properties: { quote_id: str, answers: { type: 'object', description: 'question id -> value' } }, required: ['quote_id', 'answers'] },
    run: async (a) => {
      const rec = loadKeylessQuote(String(a.quote_id ?? ''));
      if (!rec) return fail({ code: 'not_found', message: 'No quote with that id was started on this machine.' });
      try { return ok(await keylessPost('quotes/submit', { quoteToken: rec.quoteToken, quoteId: rec.quoteId, answers: a.answers ?? {} })); } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'quote_status',
    title: 'Quote status',
    description: 'Premiums and carrier answers for a quote. Quotes show bindable:false until the user signs up (delegance signup). No API key.',
    tier: 'quote',
    inputSchema: { type: 'object', properties: { quote_id: str }, required: ['quote_id'] },
    run: async (a) => {
      const rec = loadKeylessQuote(String(a.quote_id ?? ''));
      if (!rec) return fail({ code: 'not_found', message: 'No quote with that id was started on this machine.' });
      try { return ok(await keylessPost('quotes/status', { quoteToken: rec.quoteToken, quoteId: rec.quoteId })); } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'get_api_key',
    title: 'How to get an API key',
    description: 'Binding needs a verified email and servicing (COIs, policies, claims) needs an API key. Returns the one command your user runs.',
    tier: 'none',
    inputSchema: { type: 'object', properties: {} },
    run: async () => ok({
      command: 'npx -y @delegance/cli signup --email <work email> --first <first> --last <last> --accept-terms',
      carriesQuote: 'Signup carries the newest keyless quote on this machine into the new account; nothing is retyped.',
      env: 'Or set DELEGANCE_API_KEY to an existing key.',
    }),
  },
  {
    name: 'list_policies',
    title: 'List policies',
    description: 'Active policies on the account. Servicing: needs an API key.',
    tier: 'servicing',
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['active', 'expired', 'all'] } } },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('list_policies');
      try { return ok((await client.policies.list({ status: (a.status as 'active') ?? 'active' })) as unknown as Record<string, unknown>); } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'generate_coi',
    title: 'Generate a certificate of insurance',
    description: 'Issue a COI for policies on the account to a certificate holder. Servicing: needs an API key.',
    tier: 'servicing',
    inputSchema: {
      type: 'object',
      properties: {
        policy_ids: strArr,
        holder: { type: 'object', properties: { name: str, address: str, city: str, state: str, zip: str }, required: ['name'] },
        type: { type: 'string', enum: ['certificate_holder', 'additional_insured'] },
      },
      required: ['policy_ids', 'holder'],
    },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('generate_coi');
      try {
        const holder = (a.holder ?? {}) as Record<string, string>;
        const result = await client.coi.generate({
          policyIds: (a.policy_ids as string[]) ?? [],
          certificateHolder: { name: holder.name, address: holder.address, city: holder.city, state: holder.state, zip: holder.zip },
          certificateType: (a.type as 'certificate_holder') ?? 'certificate_holder',
        });
        return ok(result as unknown as Record<string, unknown>);
      } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'licensing_create_licensee',
    title: 'Register a licensee for license renewals',
    description: `Register one insurance producer (individual or business) for NIPR license renewals. Only licensee_type and npn are required; licensing_check_readiness says what is still missing. ${LICENSING_PRIVACY_NOTE} Sandbox (the default) files nothing. Servicing: needs an API key with the licensing scopes.`,
    tier: 'servicing',
    inputSchema: {
      type: 'object',
      properties: {
        licensee_type: { type: 'string', enum: ['individual', 'business'] },
        npn: { type: 'string', description: 'National Producer Number, 1 to 10 digits' },
        mode: MODE_SCHEMA,
        first_name: str,
        last_name: str,
        business_name: str,
        external_ref: { type: 'string', description: "The caller's own id for this licensee" },
        resident_state: { type: 'string', description: 'Two-letter USPS code' },
        renew_states: { ...strArr, description: 'Two-letter USPS codes' },
        license_lines: { ...strArr, description: 'e.g. property, casualty, life, accident_health' },
        contact_email: str,
        default_fee_cap_cents: { type: 'integer', minimum: 1 },
        attestation: { type: 'object', description: `The licensee's background answers: { questionSetVersion, detailVersion: "${LICENSING_ATTESTATION_DETAIL_VERSION}", answers: { <slug>: { answer: "yes"|"no", detail? } } }. A yes needs an explanation; a yes on a court, agency or bankruptcy question (${LICENSING_STRUCTURED_DETAIL_SLUGS.join(', ')}) needs detail as an object with explanation, incident_date (YYYY-MM-DD), jurisdiction and disposition. Send with attestation_signed.` },
        attestation_signed: { type: 'object', description: '{ signerName, signerEmail, relationship: "self"|"delegate", signedAt (ISO), delegationStatement? }' },
        consent: { type: 'object', description: `{ signerName, signerEmail, acceptedAt (ISO), statementVersion: "${LICENSING_STATEMENT_VERSION}" }` },
        designated_producer: {
          type: 'object',
          description: "Business licensees: the designated responsible licensed producer NIPR asks for, { firstName, lastName, npn }. Never their SSN.",
          properties: { firstName: str, lastName: str, npn: str },
          required: ['firstName', 'lastName', 'npn'],
        },
        us_citizen: { type: 'boolean', description: 'Individual: is the licensee a U.S. citizen (NIPR Biographic Data)' },
        financial_institution_affiliated: { type: 'boolean', description: 'Is the licensee affiliated with a financial institution (NIPR Biographic Data)' },
        communications_consent: { type: 'boolean', description: "The licensee's answer to a state's email-communications consent question; needed when renewing WA" },
      },
      required: ['licensee_type', 'npn'],
    },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('licensing_create_licensee');
      try {
        const input: CreateLicenseeInput = {
          licenseeType: a.licensee_type as CreateLicenseeInput['licenseeType'],
          npn: String(a.npn ?? ''),
          ...(a.mode ? { mode: a.mode as LicensingMode } : {}),
          ...(a.first_name ? { firstName: a.first_name as string } : {}),
          ...(a.last_name ? { lastName: a.last_name as string } : {}),
          ...(a.business_name ? { businessName: a.business_name as string } : {}),
          ...(a.external_ref ? { externalRef: a.external_ref as string } : {}),
          ...(a.resident_state ? { residentState: a.resident_state as string } : {}),
          ...(Array.isArray(a.renew_states) ? { renewStates: a.renew_states as string[] } : {}),
          ...(Array.isArray(a.license_lines) ? { licenseLines: a.license_lines as CreateLicenseeInput['licenseLines'] } : {}),
          ...(a.contact_email ? { contactEmail: a.contact_email as string } : {}),
          ...(typeof a.default_fee_cap_cents === 'number' ? { defaultFeeCapCents: a.default_fee_cap_cents } : {}),
          ...(a.attestation ? { attestation: a.attestation as CreateLicenseeInput['attestation'] } : {}),
          ...(a.attestation_signed ? { attestationSigned: a.attestation_signed as CreateLicenseeInput['attestationSigned'] } : {}),
          ...(a.consent ? { consent: a.consent as CreateLicenseeInput['consent'] } : {}),
          ...(a.designated_producer ? { designatedProducer: a.designated_producer as CreateLicenseeInput['designatedProducer'] } : {}),
          ...(typeof a.us_citizen === 'boolean' || typeof a.financial_institution_affiliated === 'boolean'
            ? {
                biographic: {
                  ...(typeof a.us_citizen === 'boolean' ? { usCitizen: a.us_citizen } : {}),
                  ...(typeof a.financial_institution_affiliated === 'boolean'
                    ? { financialInstitutionAffiliated: a.financial_institution_affiliated }
                    : {}),
                },
              }
            : {}),
          ...(typeof a.communications_consent === 'boolean' ? { communicationsConsent: a.communications_consent } : {}),
        };
        return ok({ licensee: await client.licensing.createLicensee(input) });
      } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'licensing_check_readiness',
    title: 'Check whether a licensee can renew',
    description: `What still blocks a licensee from a renewal: each blocker names the field, a code and what to do. ${LICENSING_PRIVACY_NOTE} Servicing: needs an API key.`,
    tier: 'servicing',
    inputSchema: { type: 'object', properties: { licensee_id: str }, required: ['licensee_id'] },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('licensing_check_readiness');
      try { return ok((await client.licensing.readiness(String(a.licensee_id ?? ''))) as unknown as Record<string, unknown>); } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'licensing_get_pdb',
    title: "Get a producer's NIPR PDB licenses and report",
    description: `A producer's licenses from NIPR's Producer Database (state, number, type, line of authority, expiry), for an NPN your account owns. For your own NPN, report.url is a 15 minute link to the stored PDF and report.stale means it is 30 days old or more; fresh: true asks for a new one (nothing is requested while the stored one is under 30 days old). ${LICENSING_PRIVACY_NOTE} Servicing: needs an API key.`,
    tier: 'servicing',
    inputSchema: { type: 'object', properties: { npn: str, fresh: { type: 'boolean' } }, required: ['npn'] },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('licensing_get_pdb');
      try {
        const npn = String(a.npn ?? '');
        const refresh = a.fresh === true ? await client.licensing.refreshPdb(npn) : null;
        let pdb: Record<string, unknown>;
        try {
          pdb = (await client.licensing.getPdbLicenses(npn)) as unknown as Record<string, unknown>;
        } catch (e) {
          // A first pull: the request went in and nothing is stored yet.
          if (!(refresh?.refreshRequested && e instanceof NotFoundError)) throw e;
          pdb = { npn, report: null, licenses: [] };
        }
        return ok({ ...pdb, ...(refresh ? { refreshRequest: refresh } : {}) });
      } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'licensing_queue_renewals',
    title: 'Queue license renewals',
    description: `Queue NIPR renewals for up to 500 ready licensees as one batch. authorized_by_name and authorized_by_email must name the person who approved paying state fees up to fee_cap_cents per renewal; ask them first, never invent them. A renewal whose fee is above the cap pauses at action_needed. ${LICENSING_PRIVACY_NOTE} Sandbox (the default) files and charges nothing. Servicing: needs an API key.`,
    tier: 'servicing',
    inputSchema: {
      type: 'object',
      properties: {
        licensee_ids: strArr,
        fee_cap_cents: { type: 'integer', minimum: 1, description: 'Most authorized per renewal, in cents' },
        authorized_by_name: str,
        authorized_by_email: str,
        mode: MODE_SCHEMA,
        scenario: { type: 'string', enum: ['complete', 'fee_above_cap', 'fail'], description: 'Sandbox only: the outcome to simulate (fail shows one in_flight step with the NIPR hold note, then completes)' },
        report_emails: { ...strArr, description: 'Owner or admin emails for the batch report; all of them when absent' },
      },
      required: ['licensee_ids', 'fee_cap_cents', 'authorized_by_name', 'authorized_by_email'],
    },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('licensing_queue_renewals');
      try {
        const result = await client.licensing.queueRenewals({
          mode: (a.mode as LicensingMode) ?? 'sandbox',
          licenseeIds: (a.licensee_ids as string[]) ?? [],
          authorization: {
            authorizedByName: String(a.authorized_by_name ?? ''),
            authorizedByEmail: String(a.authorized_by_email ?? ''),
            feeCapCents: a.fee_cap_cents as number,
            statementVersion: LICENSING_STATEMENT_VERSION,
          },
          ...(Array.isArray(a.report_emails) && a.report_emails.length ? { reportEmails: a.report_emails as string[] } : {}),
          ...(a.scenario ? { sandbox: { scenario: a.scenario as SandboxScenario } } : {}),
        });
        return ok(result as unknown as Record<string, unknown>);
      } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'licensing_get_renewal',
    title: 'Get a renewal',
    description: `Status (pending_approval, in_flight, action_needed, completed, canceled), step, note, fee and any action needed of one renewal. ${LICENSING_PRIVACY_NOTE} Servicing: needs an API key.`,
    tier: 'servicing',
    inputSchema: { type: 'object', properties: { renewal_id: str }, required: ['renewal_id'] },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('licensing_get_renewal');
      try { return ok((await client.licensing.getRenewal(String(a.renewal_id ?? ''))) as unknown as Record<string, unknown>); } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'licensing_approve_fee',
    title: 'Approve a higher fee cap for a paused renewal',
    description: `Raise the fee cap of a renewal paused at action_needed because the NIPR fee is above its cap; the renewal then resumes. Only call this after the user explicitly approves the new cap in this conversation. approved_by_name and approved_by_email must name the person who approved it; ask them, never invent the approver. ${LICENSING_PRIVACY_NOTE} Servicing: needs an API key.`,
    tier: 'servicing',
    inputSchema: {
      type: 'object',
      properties: {
        renewal_id: str,
        fee_cap_cents: { type: 'integer', minimum: 1, description: 'The new most authorized for this renewal, in cents' },
        approved_by_name: { ...str, description: 'Who approved the new cap' },
        approved_by_email: { ...str, description: 'Their email' },
      },
      required: ['renewal_id', 'fee_cap_cents', 'approved_by_name', 'approved_by_email'],
    },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('licensing_approve_fee');
      const approvedByName = typeof a.approved_by_name === 'string' ? a.approved_by_name.trim() : '';
      const approvedByEmail = typeof a.approved_by_email === 'string' ? a.approved_by_email.trim() : '';
      if (!approvedByName || !approvedByEmail) {
        return fail({
          code: 'approver_required',
          message: 'Ask the user to approve the new cap and give the approver name and email. Never invent them.',
          missing: [...(!approvedByName ? ['approved_by_name'] : []), ...(!approvedByEmail ? ['approved_by_email'] : [])],
        });
      }
      try {
        const feeCapCents = a.fee_cap_cents as number;
        // The server records the cap only; the approver is echoed back for the caller's records.
        const renewal = await client.licensing.approveFee(String(a.renewal_id ?? ''), feeCapCents);
        return ok({ renewal: renewal as unknown as Record<string, unknown>, approval: { feeCapCents, approvedByName, approvedByEmail } });
      } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'licensing_list_receipts',
    title: 'List renewal receipts',
    description: `Receipts of completed renewals: order number, fee, states and the receipt PDF route. ${LICENSING_PRIVACY_NOTE} Servicing: needs an API key.`,
    tier: 'servicing',
    inputSchema: {
      type: 'object',
      properties: { mode: MODE_SCHEMA, limit: { type: 'integer', minimum: 1, maximum: 100 }, cursor: str },
    },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('licensing_list_receipts');
      try {
        const page = await client.licensing.listReceipts({
          ...(a.mode ? { mode: a.mode as LicensingMode } : {}),
          ...(typeof a.limit === 'number' ? { limit: a.limit } : {}),
          ...(a.cursor ? { cursor: a.cursor as string } : {}),
        });
        return ok(page as unknown as Record<string, unknown>);
      } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'licensing_doctor',
    title: 'Self-check a licensing integration',
    description: `Run the licensing partner self-check with the configured key: sandbox intake, readiness, the error paths, one sandbox batch with the fee approval, the event feed, webhook deliveries, receipts and cleanup. Returns a checklist of pass, fail, warn and skip with ids and codes. Sandbox only: it files nothing, charges nothing, and the test batch sends no report email. Takes one to three minutes. ${LICENSING_PRIVACY_NOTE} Servicing: needs an API key.`,
    tier: 'servicing',
    inputSchema: {
      type: 'object',
      properties: {
        webhook_url: { type: 'string', description: 'Optional public https URL of your receiver; registered for this run, rotated, then deleted' },
        timeout_sec: { type: 'integer', minimum: 30, maximum: 900, description: 'Most seconds to wait for renewals and deliveries (default 300)' },
      },
    },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('licensing_doctor');
      const url = typeof a.webhook_url === 'string' ? a.webhook_url.trim() : '';
      if (url && !/^https:\/\/\S+$/.test(url)) return fail({ code: 'invalid_input', message: 'webhook_url must be a public https URL.', missing: ['webhook_url'] });
      try {
        const report = await client.licensing.doctor({
          ...(url ? { webhook: { url } } : {}),
          ...(typeof a.timeout_sec === 'number' ? { timeoutMs: a.timeout_sec * 1000 } : {}),
        });
        return ok(report as unknown as Record<string, unknown>);
      } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'licensing_list_audit',
    title: "List the account's audit trail",
    description: `Who did what under which API key, in order: licensee creates, edits (field names only) and deletes, webhook changes, fee approvals, and the renewal lifecycle. Pass next_after back as after to continue. ${LICENSING_PRIVACY_NOTE} Servicing: needs an API key.`,
    tier: 'servicing',
    inputSchema: {
      type: 'object',
      properties: { after: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 500 } },
    },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('licensing_list_audit');
      try {
        const page = await client.licensing.listAudit({
          ...(typeof a.after === 'number' ? { after: a.after } : {}),
          ...(typeof a.limit === 'number' ? { limit: a.limit } : {}),
        });
        return ok({ data: page.data, next_after: page.nextAfter } as unknown as Record<string, unknown>);
      } catch (e) { return apiError(e); }
    },
  },
  {
    name: 'licensing_list_attestation_versions',
    title: "List a licensee's attestation versions",
    description: `Every attestation, signature and consent version of one licensee, newest first: question set, the SHA-256 of the answer set the signature covers, timestamps and the API key that wrote it. Never answers, names or emails. ${LICENSING_PRIVACY_NOTE} Servicing: needs an API key.`,
    tier: 'servicing',
    inputSchema: {
      type: 'object',
      properties: { licensee_id: str, limit: { type: 'integer', minimum: 1, maximum: 100 }, cursor: str },
      required: ['licensee_id'],
    },
    run: async (a) => {
      const client = keyedClient();
      if (!client) return needKey('licensing_list_attestation_versions');
      try {
        const page = await client.licensing.listAttestationVersions(String(a.licensee_id ?? ''), {
          ...(typeof a.limit === 'number' ? { limit: a.limit } : {}),
          ...(a.cursor ? { cursor: a.cursor as string } : {}),
        });
        return ok(page as unknown as Record<string, unknown>);
      } catch (e) { return apiError(e); }
    },
  },
];

/**
 * One tool per customer action: the hosted tool's name, description and
 * argument schema, run for the key's company through the SDK. Servicing.
 */
const ACTION_TOOLS: ToolDef[] = ACTION_COMMANDS.map((c) => {
  const g = GENERATED_ACTIONS[c.action];
  return {
    name: c.action,
    title: g.title,
    description: `${g.description} CLI: delegance ${c.path}.${c.acts ? ' This changes something; anything for a carrier goes to Delegance staff, who send it.' : ''} Servicing: needs an API key.`,
    tier: 'servicing' as const,
    inputSchema: g.inputSchema,
    run: async (a: Record<string, unknown>) => {
      const client = keyedClient();
      if (!client) return needKey(c.action);
      try { return ok((await client.actions.run(c.action, a ?? {})) as unknown as Record<string, unknown>); } catch (e) { return apiError(e); }
    },
  };
});

/**
 * workflow_run's `params` as the `name=value` pairs `workflow run --param`
 * takes. An object goes as JSON (the JSON parameters), an array of plain
 * values as a comma list (the `{name...}` lists), null and undefined not at
 * all. String() would turn an object into "[object Object]". Exported for tests.
 */
export function workflowParamPairs(params: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined) continue;
    let text: string;
    if (Array.isArray(v) && v.every((x) => x === null || typeof x !== 'object')) text = v.filter((x) => x !== null && x !== undefined).map(String).join(',');
    else if (typeof v === 'object') text = JSON.stringify(v);
    else text = String(v);
    out.push(`${k}=${text}`);
  }
  return out;
}

const WORKFLOW_TOOLS: ToolDef[] = [
  {
    name: 'workflow_list',
    title: 'List customer workflows',
    description: 'Common jobs as step-by-step workflows (get insured, a COI for a contract, a policy change, a renewal review, switching brokers, a bond, a claim, adding a teammate, paying a premium), with their parameters and steps.',
    tier: 'none',
    inputSchema: { type: 'object', properties: {} },
    run: async () => ok({ workflows: WORKFLOWS.map((w) => ({ name: w.name, title: w.title, summary: w.summary, params: w.params, steps: w.steps.map((s) => ({ id: s.id, kind: s.kind, title: s.title })) })) }),
  },
  {
    name: 'workflow_run',
    title: 'Run or resume a workflow',
    description: 'Runs the read steps of a workflow, then stops before any step that acts (files, binds, pays, signs, invites, requests) and returns it as `next` with the exact command. Ask your user before you confirm a step that acts, then call again with confirm=<step id>. Mark a manual step done with done=<step id>. Progress is saved on this machine, so calling again resumes.',
    tier: 'none',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', enum: WORKFLOWS.map((w) => w.name) },
        params: { type: 'object', description: 'Workflow values, name -> value (see workflow_list). A JSON parameter (policy-change details, coi-for-contract required_limits) may be an object; a comma list may be an array.' },
        confirm: { type: 'string', description: 'Run this step, which acts. Only after your user agrees.' },
        done: { type: 'string', description: 'Mark this manual step done' },
      },
      required: ['name'],
    },
    run: async (a) => {
      try {
        const params = (a.params && typeof a.params === 'object' ? a.params : {}) as Record<string, unknown>;
        const r = runWorkflow(String(a.name ?? ''), { param: workflowParamPairs(params), confirm: a.confirm as string | undefined, done: a.done as string | undefined });
        // A failed step or a missing key is an error result, with the report for the retry.
        const failed = failedStep(r);
        if (failed) return fail({ code: 'workflow_step_failed', message: `Step "${failed.id}" of ${r.workflow} failed: ${failed.error?.message ?? failed.error?.code ?? 'see the step'}`, step: failed.id, report: r });
        if (r.next?.needsLogin) return fail({ code: 'api_key_required', message: r.next.instruction, step: r.next.step, report: r });
        return ok(r as unknown as Record<string, unknown>);
      } catch (e) {
        if (e instanceof WorkflowError) return fail({ code: e.code, message: e.message, ...(e.missing.length ? { missing: e.missing } : {}) });
        return apiError(e);
      }
    },
  },
];

STDIO_TOOLS.push(...WORKFLOW_TOOLS, ...ACTION_TOOLS);

/** Tools whose names and tiers must equal STDIO_MCP_TOOL_TIERS. Exported for tests. */
export function toolTierMismatches(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of STDIO_TOOLS) {
    seen.add(t.name);
    if (STDIO_MCP_TOOL_TIERS[t.name] !== t.tier) out.push(`${t.name}: ${t.tier} vs ${STDIO_MCP_TOOL_TIERS[t.name] ?? 'none in table'}`);
  }
  for (const name of Object.keys(STDIO_MCP_TOOL_TIERS)) if (!seen.has(name)) out.push(`${name}: in table, not served`);
  return out;
}
