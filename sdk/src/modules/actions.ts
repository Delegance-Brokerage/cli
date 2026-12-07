/**
 * Actions Module: the customer actions of the Delegance connector, for your
 * own company: endorsements, renewals, broker of record, team, company facts,
 * ACORD form data, document fields and pages, coverage questions, COI
 * requirement checks, invoices and financing, bond discovery, meetings.
 *
 * Each action takes the same arguments as the tool of the same name on the
 * hosted MCP server (`/api/mcp`) and runs for the key's company only. Changes
 * that reach a carrier (an endorsement, a renewal acceptance) are requests
 * Delegance's team handles; nothing here emails a carrier.
 *
 * `run(name, args)` calls any action; the named methods are the same call.
 * A refusal by the action itself (for example, a viewer inviting a teammate)
 * throws a DeleganceError with `code: 'action_failed'` and the reason in
 * `message`.
 */

import { HttpClient } from '../utils/http';

/** Every action name the API serves (POST /api/v1/actions/{name}). */
export const ACTION_NAMES = [
  'add_subsidiary',
  'analyze_claims_scenario',
  'analyze_coi_requirements',
  'bond_finder_links',
  'bond_scan_results',
  'calculate_insurance_costs',
  'change_org_member_role',
  'check_regulatory_compliance',
  'compare_policy_options',
  'correct_document_extracted_field',
  'explain_insurance_term',
  'explore_policy_relationships',
  'fetch_document_pages',
  'get_billing_status',
  'get_bond_requirements',
  'get_bor_status',
  'get_coi_history',
  'get_coi_requirement_check',
  'get_company_profile',
  'get_coverage_recommendations',
  'get_document_extracted_details',
  'get_document_table_of_contents',
  'get_endorsement_status',
  'get_financing_offer',
  'get_policy_renewal_information',
  'get_portal_login',
  'get_quote_gap_report',
  'get_quote_questions',
  'gov_law_search',
  'initiate_bor_signing',
  'invite_org_member',
  'list_acord_form_data',
  'list_available_coverages',
  'list_coi_requirement_checks',
  'list_company_addresses',
  'list_company_contacts',
  'list_document_types',
  'list_endorsement_requests',
  'list_invoices',
  'list_org_members',
  'list_renewal_proposals',
  'read_document_extracted_fields',
  'remove_org_member',
  'request_endorsement',
  'rerun_coi_requirement_check',
  'save_coi_requirement_check',
  'schedule_meeting',
  'search_document_sections',
  'search_policy_coverage_details',
  'search_policy_exclusions',
  'suggest_bonds',
  'update_acord_form_data',
  'update_company_info',
  'wc_state_market',
] as const;

export type ActionName = (typeof ACTION_NAMES)[number];

/**
 * Actions that change something. Each call sends an Idempotency-Key, so the
 * SDK's retry after a timeout replays the first answer instead of, say,
 * inviting twice. Pass your own key to make your own retries safe too.
 */
export const WRITE_ACTIONS: ReadonlySet<string> = new Set([
  'add_subsidiary',
  'change_org_member_role',
  'correct_document_extracted_field',
  'get_portal_login',
  'initiate_bor_signing',
  'invite_org_member',
  'remove_org_member',
  'request_endorsement',
  'rerun_coi_requirement_check',
  'save_coi_requirement_check',
  'schedule_meeting',
  'update_acord_form_data',
  'update_company_info',
]);

export type ActionArgs = Record<string, unknown>;

type WebCrypto = { randomUUID?: () => string; getRandomValues?: <T extends ArrayBufferView>(a: T) => T };

/**
 * Web Crypto: globalThis.crypto in browsers and Node 19+. Node 18 exposes it
 * only behind a flag, so there it comes from Node's own `crypto` module,
 * loaded on demand with a computed specifier: a browser bundle never pulls it
 * in, and a browser always has the global.
 */
async function webCrypto(): Promise<WebCrypto | undefined> {
  const g = (globalThis as { crypto?: WebCrypto }).crypto;
  if (g?.randomUUID || g?.getRandomValues) return g;
  const node = (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node;
  if (!node) return undefined;
  try {
    const specifier = ['node', 'crypto'].join(':');
    const mod = (await import(/* webpackIgnore: true */ specifier)) as { webcrypto?: WebCrypto; default?: { webcrypto?: WebCrypto } };
    return mod.webcrypto ?? mod.default?.webcrypto;
  } catch {
    return undefined;
  }
}

/** A v4 UUID from Web Crypto (webCrypto). */
async function newIdempotencyKey(): Promise<string> {
  const c = await webCrypto();
  if (c?.randomUUID) return c.randomUUID();
  if (!c?.getRandomValues) throw new Error('No Web Crypto here: pass opts.idempotencyKey for a write action.');
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export interface ActionResult<T = unknown> {
  action: string;
  /** The action's structured result. */
  result: T;
  /** A one-paragraph plain-language summary of the result. */
  text: string;
}

export class ActionsModule {
  constructor(private http: HttpClient) {}

  /** Run one action by name. */
  async run<T = unknown>(name: ActionName | string, args: ActionArgs = {}, opts: { idempotencyKey?: string } = {}): Promise<ActionResult<T>> {
    const key = opts.idempotencyKey ?? (WRITE_ACTIONS.has(name) ? await newIdempotencyKey() : undefined);
    const res = await this.http.request<{ data: ActionResult<T> }>({
      method: 'POST',
      path: `/api/v1/actions/${encodeURIComponent(name)}`,
      body: { arguments: args },
      // The route's per-action ledger replays a keyed call, so the client may
      // resend it with the same key after a timeout instead of leaving the
      // outcome unknown.
      ...(key ? { headers: { 'Idempotency-Key': key }, idempotent: true } : {}),
    });
    return res.data;
  }

  // Coverage questions about your own policies
  searchCoverage(args: ActionArgs) { return this.run('search_policy_coverage_details', args); }
  searchExclusions(args: ActionArgs) { return this.run('search_policy_exclusions', args); }
  explainTerm(args: ActionArgs) { return this.run('explain_insurance_term', args); }
  coverageRecommendations(args: ActionArgs = {}) { return this.run('get_coverage_recommendations', args); }
  comparePolicyOptions(args: ActionArgs = {}) { return this.run('compare_policy_options', args); }
  analyzeClaimsScenario(args: ActionArgs) { return this.run('analyze_claims_scenario', args); }
  insuranceCosts(args: ActionArgs = {}) { return this.run('calculate_insurance_costs', args); }
  policyRelationships(args: ActionArgs) { return this.run('explore_policy_relationships', args); }
  checkCompliance(args: ActionArgs = {}) { return this.run('check_regulatory_compliance', args); }
  wcStateMarket(args: ActionArgs) { return this.run('wc_state_market', args); }
  legalSearch(args: ActionArgs) { return this.run('gov_law_search', args); }

  // Quoting reads
  availableCoverages() { return this.run('list_available_coverages', {}); }
  quoteQuestions(args: ActionArgs) { return this.run('get_quote_questions', args); }
  quoteGaps(args: ActionArgs = {}) { return this.run('get_quote_gap_report', args); }

  // Endorsements (requests Delegance's team sends to the carrier)
  listEndorsements(args: ActionArgs = {}) { return this.run('list_endorsement_requests', args); }
  endorsementStatus(args: ActionArgs) { return this.run('get_endorsement_status', args); }
  requestEndorsement(args: ActionArgs) { return this.run('request_endorsement', args); }

  // Renewals
  renewalInfo(args: ActionArgs = {}) { return this.run('get_policy_renewal_information', args); }
  renewalProposals(args: ActionArgs = {}) { return this.run('list_renewal_proposals', args); }

  // Broker of record
  borStatus() { return this.run('get_bor_status', {}); }
  startBorSigning(args: ActionArgs = {}) { return this.run('initiate_bor_signing', args); }

  // Team (owner or admin)
  listTeam(args: ActionArgs = {}) { return this.run('list_org_members', args); }
  inviteTeammate(args: ActionArgs) { return this.run('invite_org_member', args); }
  removeTeammate(args: ActionArgs) { return this.run('remove_org_member', args); }
  changeTeammateRole(args: ActionArgs) { return this.run('change_org_member_role', args); }

  // Company facts
  companyProfile(args: ActionArgs = {}) { return this.run('get_company_profile', args); }
  companyAddresses(args: ActionArgs = {}) { return this.run('list_company_addresses', args); }
  companyContacts(args: ActionArgs = {}) { return this.run('list_company_contacts', args); }
  updateCompany(args: ActionArgs) { return this.run('update_company_info', args); }
  addSubsidiary(args: ActionArgs) { return this.run('add_subsidiary', args); }

  // ACORD form data
  listAcordData(args: ActionArgs = {}) { return this.run('list_acord_form_data', args); }
  updateAcordData(args: ActionArgs) { return this.run('update_acord_form_data', args); }

  // Documents
  documentTypes(args: ActionArgs = {}) { return this.run('list_document_types', args); }
  documentFields(args: ActionArgs) { return this.run('read_document_extracted_fields', args); }
  documentDetails(args: ActionArgs) { return this.run('get_document_extracted_details', args); }
  documentToc(args: ActionArgs) { return this.run('get_document_table_of_contents', args); }
  searchDocumentSections(args: ActionArgs) { return this.run('search_document_sections', args); }
  documentPages(args: ActionArgs) { return this.run('fetch_document_pages', args); }
  correctDocumentField(args: ActionArgs) { return this.run('correct_document_extracted_field', args); }

  // Certificates of insurance
  analyzeCoiRequirements(args: ActionArgs = {}) { return this.run('analyze_coi_requirements', args); }
  coiHistory(args: ActionArgs = {}) { return this.run('get_coi_history', args); }
  listCoiChecks(args: ActionArgs = {}) { return this.run('list_coi_requirement_checks', args); }
  getCoiCheck(args: ActionArgs) { return this.run('get_coi_requirement_check', args); }
  saveCoiCheck(args: ActionArgs) { return this.run('save_coi_requirement_check', args); }
  rerunCoiCheck(args: ActionArgs) { return this.run('rerun_coi_requirement_check', args); }

  // Billing and financing
  billingStatus() { return this.run('get_billing_status', {}); }
  invoices(args: ActionArgs = {}) { return this.run('list_invoices', args); }
  financingOffer(args: ActionArgs) { return this.run('get_financing_offer', args); }

  // Bonds discovery
  bondFinderLinks(args: ActionArgs = {}) { return this.run('bond_finder_links', args); }
  suggestBonds(args: ActionArgs = {}) { return this.run('suggest_bonds', args); }
  bondRequirements() { return this.run('get_bond_requirements', {}); }
  bondScanResults(args: ActionArgs = {}) { return this.run('bond_scan_results', args); }

  // Meetings and the portal
  scheduleMeeting(args: ActionArgs = {}) { return this.run('schedule_meeting', args); }
  portalLink(args: ActionArgs = {}) { return this.run('get_portal_login', args); }
}
