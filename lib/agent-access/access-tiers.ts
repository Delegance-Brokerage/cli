/**
 * Quote tier vs servicing tier: the ONE table of which credential each CLI
 * command, MCP tool and /api/v1 route needs. The CLI (`cli/src`), the hosted
 * MCP server (`app/api/mcp`), the CLI's stdio MCP server and the keyless API
 * routes all read it. Pure data and helpers: no IO, no imports, so the CLI
 * bundles it as-is.
 *
 * The rule (Alex, 2026-10-21): quotes are free, servicing needs the API key.
 *
 *   none       no credential at all: help, the agent guide, local config,
 *              signup and login themselves, reading the Terms.
 *   quote      runs with NO key under the keyless limits (per install, per IP,
 *              daily caps): appetite, indicative quotes, real instant carrier
 *              quotes, the "what we need" list, and document upload in
 *              service of a quote. A key lifts the keyless limits.
 *   identity   a verified email first: bind and pay. The terminal signup
 *              carries the keyless quote into the new account.
 *   servicing  an API key: COIs, endorsements and policy changes, policy and
 *              document reads, claims, renewals, cancellations, account data.
 *
 * Tests fail when a CLI command, a hosted MCP tool, a stdio MCP tool or a v1
 * route exists without a row here (cli/src/__tests__/access-tiers.test.ts and
 * lib/agent-access/__tests__/access-tiers.test.ts).
 *
 * Spec: docs/features/keyless-quote-tier.md
 */

export type AccessTier = 'none' | 'quote' | 'identity' | 'servicing';

export const ACCESS_TIERS: readonly AccessTier[] = ['none', 'quote', 'identity', 'servicing'];

/** The command an agent runs to get a key. Printed in every key-required error. */
export const GET_KEY_COMMAND = 'delegance signup';

/** The same, for an agent that launches the CLI through npx. */
export const GET_KEY_COMMAND_NPX = 'npx -y @delegance/cli signup';

/**
 * CLI commands by their full path (`<group> <sub>`; a single command is just
 * its name). `program` in cli/src/program.ts must register exactly these.
 */
export const CLI_COMMAND_TIERS: Readonly<Record<string, AccessTier>> = Object.freeze({
  // No credential
  'agent-guide': 'none',
  mcp: 'none',
  signup: 'none',
  verify: 'none',
  login: 'none',
  'auth login': 'none',
  'auth logout': 'none',
  terms: 'none',
  'config show': 'none',
  'config set': 'none',
  'config get': 'none',
  'config reset': 'none',
  'config env': 'none',
  'config profiles': 'none',
  'config use-profile': 'none',
  'config set-profile': 'none',

  // Quote tier: keyless under the limits
  'appetite match': 'quote',
  // Carrier-blind capability catalog: the summary needs nothing, the check runs keyless.
  capabilities: 'none',
  check: 'quote',
  'appetite status': 'quote',
  'quote needs': 'quote',
  'quote indicative': 'quote',
  'quote start': 'quote',
  'quote submit': 'quote',
  'quote status': 'quote',
  'doc upload': 'quote',

  // Identity: a verified email before the sale
  bind: 'identity',
  pay: 'identity',
  // Carrier payment reads: identity like the other payment reads.
  'policy payments': 'identity',
  'policy receipt': 'identity',

  // Servicing: an API key
  'auth status': 'servicing',
  'auth refresh': 'servicing',
  'auth whoami': 'servicing',
  'terms accept': 'servicing',
  'company list': 'servicing',
  'company create': 'servicing',
  'company use': 'servicing',
  'company current': 'servicing',
  'doc list': 'servicing',
  'doc status': 'servicing',
  'doc wait': 'servicing',
  'doc reprocess': 'servicing',
  'doc archive': 'servicing',
  'doc unarchive': 'servicing',
  ask: 'servicing',
  'ask query': 'servicing',
  'ask session': 'servicing',
  'quote carriers': 'servicing',
  'quote request': 'servicing',
  'quote list': 'servicing',
  'quote wait': 'servicing',
  'quote get': 'servicing',
  'quote cancel': 'servicing',
  'quote handoff': 'servicing',
  'policy list': 'servicing',
  'policy expiring': 'servicing',
  'policy get': 'servicing',
  'policy docs': 'servicing',
  'policy cancel': 'servicing',
  'policy sign': 'servicing',
  'policy cancellation': 'servicing',
  // Live carrier reads of a policy placed with a connected carrier.
  'policy carrier-status': 'servicing',
  'policy carrier-documents': 'servicing',
  'policy payment-plans': 'servicing',
  'coi generate': 'servicing',
  'coi list': 'servicing',
  'sov upload': 'servicing',
  'sov list': 'servicing',
  'sov status': 'servicing',
  'lead create': 'servicing',
  'knowledge search': 'servicing',
  'knowledge notecards': 'servicing',
  'knowledge facts': 'servicing',
  'onboarding status': 'servicing',
  'onboarding state': 'servicing',
  'onboarding verify': 'servicing',
  'onboarding wait': 'servicing',
  'usage summary': 'servicing',
  'usage daily': 'servicing',
  'usage limits': 'servicing',
  'keys list': 'servicing',
  'keys create': 'servicing',
  'keys rotate': 'servicing',
  'keys revoke': 'servicing',
  billing: 'servicing',
  'bond quote': 'servicing',
  'bond answer': 'servicing',
  'bond status': 'servicing',
  'claim file': 'servicing',
  'claim list': 'servicing',
  'claim status': 'servicing',
  feedback: 'servicing',
  // Licensing renewal partner API (spec 2026-11-05-licensing-partner-api-design.md D10, D11).
  'licensing licensee add': 'servicing',
  'licensing licensee list': 'servicing',
  'licensing licensee show': 'servicing',
  'licensing licensee readiness': 'servicing',
  'licensing licensee identity-link': 'servicing',
  'licensing renew': 'servicing',
  'licensing status': 'servicing',
  'licensing approve-fee': 'servicing',
  'licensing receipts': 'servicing',
  'licensing receipt': 'servicing',
  'licensing webhook add': 'servicing',
  'licensing webhook list': 'servicing',
  'licensing webhook rm': 'servicing',
  'licensing licensee history': 'servicing',
  'licensing audit': 'servicing',
  // Our own NIPR PDB report (docs/features/nipr-pdb-report.md, "On demand").
  'licensing pdb': 'servicing',
  'licensing doctor': 'servicing',
  whoami: 'servicing',

  // Workflows chain other commands, each with its own tier; the workflow
  // commands themselves read and write only local progress.
  'workflow list': 'none',
  'workflow show': 'none',
  'workflow run': 'none',
  'workflow status': 'none',
  'workflow reset': 'none',
  actions: 'none',
  // Approving a carrier quote happens in the portal; the command prints the page.
  'quote approve': 'none',

  // Customer actions (POST /api/v1/actions/{name}, cli/src/actions/catalog.ts).
  'coverage search': 'servicing',
  'coverage exclusions': 'servicing',
  'coverage explain': 'servicing',
  'coverage recommend': 'servicing',
  'coverage compare': 'servicing',
  'coverage scenario': 'servicing',
  'coverage costs': 'servicing',
  'coverage relationships': 'servicing',
  'compliance check': 'servicing',
  'compliance wc-market': 'servicing',
  'legal search': 'servicing',
  'quote coverages': 'servicing',
  'quote questions': 'servicing',
  'quote gaps': 'servicing',
  'endorsement list': 'servicing',
  'endorsement status': 'servicing',
  'endorsement request': 'servicing',
  'renewal info': 'servicing',
  'renewal proposals': 'servicing',
  'bor status': 'servicing',
  'bor sign': 'servicing',
  'team list': 'servicing',
  'team invite': 'servicing',
  'team remove': 'servicing',
  'team role': 'servicing',
  'company profile': 'servicing',
  'company addresses': 'servicing',
  'company contacts': 'servicing',
  'company update': 'servicing',
  'company add-subsidiary': 'servicing',
  'acord list': 'servicing',
  'acord update': 'servicing',
  'doc types': 'servicing',
  'doc fields': 'servicing',
  'doc details': 'servicing',
  'doc toc': 'servicing',
  'doc search': 'servicing',
  'doc pages': 'servicing',
  'doc correct': 'servicing',
  'coi analyze': 'servicing',
  'coi history': 'servicing',
  'coi check list': 'servicing',
  'coi check get': 'servicing',
  'coi check save': 'servicing',
  'coi check rerun': 'servicing',
  'billing status': 'servicing',
  'billing invoices': 'servicing',
  'billing financing': 'servicing',
  'bond find': 'servicing',
  'bond suggest': 'servicing',
  'bond requirements': 'servicing',
  'bond scan': 'servicing',
  'meeting schedule': 'servicing',
  portal: 'servicing',
});

/**
 * Tools of the CLI's stdio MCP server (`delegance mcp`). Every quote-tier tool
 * runs keyless; a servicing tool answers `api_key_required` without a key.
 */
export const STDIO_MCP_TOOL_TIERS: Readonly<Record<string, AccessTier>> = Object.freeze({
  delegance_agent_guide: 'none',
  check_appetite: 'quote',
  check_capability: 'quote',
  quote_needs: 'quote',
  indicative_quote: 'quote',
  start_quote: 'quote',
  submit_quote_answers: 'quote',
  quote_status: 'quote',
  get_api_key: 'none',
  list_policies: 'servicing',
  generate_coi: 'servicing',
  licensing_create_licensee: 'servicing',
  licensing_check_readiness: 'servicing',
  licensing_queue_renewals: 'servicing',
  licensing_get_renewal: 'servicing',
  licensing_approve_fee: 'servicing',
  licensing_list_receipts: 'servicing',
  licensing_list_audit: 'servicing',
  licensing_list_attestation_versions: 'servicing',
  licensing_get_pdb: 'servicing',
  licensing_doctor: 'servicing',
  // Workflows: each step keeps its own command's tier.
  workflow_list: 'none',
  workflow_run: 'none',
  // Customer actions: the hosted tool of the same name, run for the key's
  // company through POST /api/v1/actions/{name} (cli/src/actions/catalog.ts).
  search_policy_coverage_details: 'servicing',
  search_policy_exclusions: 'servicing',
  explain_insurance_term: 'servicing',
  get_coverage_recommendations: 'servicing',
  compare_policy_options: 'servicing',
  analyze_claims_scenario: 'servicing',
  calculate_insurance_costs: 'servicing',
  explore_policy_relationships: 'servicing',
  check_regulatory_compliance: 'servicing',
  wc_state_market: 'servicing',
  gov_law_search: 'servicing',
  list_available_coverages: 'servicing',
  get_quote_questions: 'servicing',
  get_quote_gap_report: 'servicing',
  list_endorsement_requests: 'servicing',
  get_endorsement_status: 'servicing',
  request_endorsement: 'servicing',
  get_policy_renewal_information: 'servicing',
  list_renewal_proposals: 'servicing',
  get_bor_status: 'servicing',
  initiate_bor_signing: 'servicing',
  list_org_members: 'servicing',
  invite_org_member: 'servicing',
  remove_org_member: 'servicing',
  change_org_member_role: 'servicing',
  get_company_profile: 'servicing',
  list_company_addresses: 'servicing',
  list_company_contacts: 'servicing',
  update_company_info: 'servicing',
  add_subsidiary: 'servicing',
  list_acord_form_data: 'servicing',
  update_acord_form_data: 'servicing',
  list_document_types: 'servicing',
  read_document_extracted_fields: 'servicing',
  get_document_extracted_details: 'servicing',
  get_document_table_of_contents: 'servicing',
  search_document_sections: 'servicing',
  fetch_document_pages: 'servicing',
  correct_document_extracted_field: 'servicing',
  analyze_coi_requirements: 'servicing',
  get_coi_history: 'servicing',
  list_coi_requirement_checks: 'servicing',
  get_coi_requirement_check: 'servicing',
  save_coi_requirement_check: 'servicing',
  rerun_coi_requirement_check: 'servicing',
  get_billing_status: 'servicing',
  list_invoices: 'servicing',
  get_financing_offer: 'servicing',
  bond_finder_links: 'servicing',
  suggest_bonds: 'servicing',
  get_bond_requirements: 'servicing',
  bond_scan_results: 'servicing',
  schedule_meeting: 'servicing',
  get_portal_login: 'servicing',
});

/**
 * Tools of the hosted MCP server (`app/api/mcp`, REGISTERED_MCP_TOOL_NAMES).
 * That endpoint authenticates every call (OAuth or a key), so nothing there is
 * keyless; the tier records what the tool is, for the classification test and
 * for the day a keyless remote endpoint exists.
 */
export const HOSTED_MCP_TOOL_TIERS: Readonly<Record<string, AccessTier>> = Object.freeze({
  explain_insurance_term: 'none',
  search: 'servicing',
  fetch: 'servicing',
  check_appetite: 'quote',
  check_capability: 'quote',
  wc_state_market: 'quote',
  // DLT Alert cyber warranty: reads the company's defaults; enrollment writes.
  list_cyber_warranty_plans: 'servicing',
  enroll_cyber_warranty: 'servicing',
  // Public official-source search; no tenant data (docs/features/gov-index.md).
  gov_law_search: 'quote',
  get_quote_questions: 'quote',
  get_quote_gap_report: 'quote',
  list_available_carriers: 'quote',
  list_available_coverages: 'quote',
  submit_quote_request: 'quote',
  get_quote_status: 'quote',
  list_quotes: 'quote',
  get_coverage_recommendations: 'quote',
  approve_carrier_quote: 'identity',
  search_policy_coverage_details: 'servicing',
  get_policy_renewal_information: 'servicing',
  search_policy_exclusions: 'servicing',
  check_regulatory_compliance: 'servicing',
  analyze_coi_requirements: 'servicing',
  analyze_claims_scenario: 'servicing',
  compare_policy_options: 'servicing',
  get_document_status: 'servicing',
  list_company_documents: 'servicing',
  list_endorsement_requests: 'servicing',
  get_endorsement_status: 'servicing',
  list_company_contacts: 'servicing',
  list_invoices: 'servicing',
  get_billing_status: 'servicing',
  get_payment_link: 'servicing',
  get_financing_offer: 'servicing',
  list_renewal_proposals: 'servicing',
  generate_acord_certificate: 'servicing',
  upload_document: 'servicing',
  request_endorsement: 'servicing',
  get_company_profile: 'servicing',
  get_portal_login: 'servicing',
  get_bor_status: 'servicing',
  initiate_bor_signing: 'servicing',
  calculate_insurance_costs: 'servicing',
  read_document_extracted_fields: 'servicing',
  explore_policy_relationships: 'servicing',
  get_document_table_of_contents: 'servicing',
  list_document_types: 'servicing',
  search_document_sections: 'servicing',
  fetch_document_pages: 'servicing',
  update_company_info: 'servicing',
  get_document_extracted_details: 'servicing',
  list_acord_form_data: 'servicing',
  update_acord_form_data: 'servicing',
  list_company_addresses: 'servicing',
  property_schedule: 'servicing',
  loss_history: 'servicing',
  coverage_schedule: 'servicing',
  correct_document_extracted_field: 'servicing',
  get_coi_history: 'servicing',
  add_subsidiary: 'servicing',
  list_org_members: 'servicing',
  invite_org_member: 'servicing',
  remove_org_member: 'servicing',
  change_org_member_role: 'servicing',
  bond_finder_links: 'quote',
  suggest_bonds: 'quote',
  get_bond_requirements: 'servicing',
  bond_scan_results: 'servicing',
  start_bond_quote: 'quote',
  submit_bond_quote_answers: 'quote',
  get_bond_quote_status: 'quote',
  schedule_meeting: 'servicing',
  file_claim: 'servicing',
  list_claims: 'servicing',
  get_claim_status: 'servicing',
  // The company's own loss-run analysis (docs/features/loss-analysis.md).
  get_loss_analysis: 'servicing',
  claim_first_response: 'servicing',
  get_carrier_claims_contact: 'servicing',
  add_claim_attachment: 'servicing',
  list_claim_attachments: 'servicing',
  request_loss_runs: 'servicing',
  get_loss_run_request_status: 'servicing',
  ask_orin: 'servicing',
  // Holdings-key portfolio reads (Symphony demo pods D3): registered since
  // #6111 without a tier, which left this table's exhaustiveness test red.
  list_portfolio_renewals: 'servicing',
  check_portfolio_coverage_requirement: 'servicing',
  get_portfolio_tree: 'servicing',
  list_shared_entities: 'servicing',
  get_entity_detail: 'servicing',
  ask_portfolio: 'servicing',
  find_building: 'servicing',
  request_entity_access: 'servicing',
  get_access_request_status: 'servicing',
  propose_action: 'servicing',
  get_action_status: 'servicing',
  open_coverage_home: 'servicing',
  open_coverage_panel: 'servicing',
  // MCP service tools (#6754, the COI requirement checks, #8005): registered
  // without a tier, which left this table's exhaustiveness test red.
  // Binding needs a verified email; renewals, cancellations, COI checks and
  // feedback from a company member need the key.
  request_bind: 'identity',
  get_bind_request_status: 'identity',
  respond_to_renewal_proposal: 'servicing',
  request_policy_cancellation: 'servicing',
  get_cancellation_request_status: 'servicing',
  save_coi_requirement_check: 'servicing',
  list_coi_requirement_checks: 'servicing',
  get_coi_requirement_check: 'servicing',
  rerun_coi_requirement_check: 'servicing',
  report_feedback: 'servicing',
});

/**
 * WebMCP tools on PUBLIC pages (lib/webmcp/catalog.ts rows with access
 * 'public': the landing, market and resource sites, bonds and guide pages,
 * the www apex, and portal /login). Each reads what the page rendered or
 * navigates to the public intake, so each is keyless: `none`. A public page
 * may never carry an `identity` or `servicing` tool; submitting to a carrier,
 * binding and tenant reads stay behind the portal's own session
 * (lib/webmcp/call-handler.ts). The signed-in portal's session rows are not
 * listed: they authenticate through that session. Test:
 * lib/agent-access/__tests__/access-tiers.test.ts.
 */
export const WEBMCP_PUBLIC_TOOL_TIERS: Readonly<Record<string, AccessTier>> = Object.freeze({
  get_site_info: 'none',
  list_coverages_for_vertical: 'none',
  get_statutory_requirements: 'none',
  get_marketplace_requirements: 'none',
  search_bonds: 'none',
  start_application: 'none',
  search_site: 'none',
  answer_coverage_question: 'none',
  open_portal_intake: 'none',
  lookup_coverage_requirement: 'none',
});

/**
 * /api/v1 routes, keyed `<METHOD> <path under /api/v1>` with Next's dynamic
 * segment names. A keyless (`quote`) row is served by app/api/v1/keyless/*;
 * every other row authenticates as it always has.
 */
export const API_ROUTE_TIERS: Readonly<Record<string, AccessTier>> = Object.freeze({
  // Keyless quote tier
  'POST /keyless/appetite': 'quote',
  'POST /keyless/indicative': 'quote',
  'POST /keyless/quotes/needs': 'quote',
  'POST /keyless/quotes': 'quote',
  'POST /keyless/quotes/submit': 'quote',
  'POST /keyless/quotes/status': 'quote',
  'POST /keyless/documents': 'quote',
 // Carrier-blind capability catalog (docs/features/capability-catalog.md).
  'POST /keyless/capabilities/check': 'quote',
  // Partner evaluation kit: a market map and packet from a partner's counts (docs/features/partner-evaluation-kit.md).
  'POST /keyless/market-map': 'quote',
  'POST /keyless/market-map/packet': 'quote',
  // The identity step: adopts the keyless quote into a terminal signup.
  'POST /keyless/claim': 'none',
  // Capability read for the CLI's "Quotes are free" hint: is the keyless tier on?
  'GET /keyless/status': 'none',

  // No credential (or a credential the route mints itself)
  'GET /legal/terms': 'none',
  'GET /capabilities': 'none',
  'POST /companies': 'none',
  'POST /onboarding/cli-enroll': 'none',
  'POST /onboarding/cli-exchange': 'none',
  'POST /onboarding/verification': 'none',
  'GET /onboarding/verification/confirm': 'none',
  'POST /onboarding/verification/confirm': 'none',
  'POST /auth/device': 'none',
  'POST /auth/device/token': 'none',
  'GET /onboarding/gpt/openapi.json': 'none',
  // Licensing partner OpenAPI document: public, 404 while the API is dark.
  'GET /licensing/openapi.json': 'none',
  'POST /onboarding/gpt/start': 'none',
  'POST /onboarding/gpt/submit': 'none',
  'POST /onboarding/gpt/scrape-result': 'none',
  'POST /onboarding/gpt/quote/start': 'quote',
  'POST /onboarding/gpt/quote/submit': 'quote',
  'POST /onboarding/gpt/quote/status': 'quote',

  // Keyed quoting (a key lifts the keyless limits)
  'POST /appetite/match': 'quote',
  // Partner class lists with depth: a partner key with appetite:read.
  'GET /appetite/capabilities': 'servicing',
  'GET /appetite/match/[jobId]': 'quote',
  'POST /quotes/instant/session': 'quote',
  'POST /quotes/instant/submit': 'quote',
  'GET /quotes/instant/[submissionId]': 'quote',
  'POST /quotes/instant/[submissionId]/retry': 'quote',
  'POST /quotes/instant/[submissionId]/broker-handoff': 'servicing',
  'POST /quotes/instant/[submissionId]/broker-handoff/questions': 'servicing',
  'GET /quotes/gaps': 'quote',
  'GET /quotes/carriers': 'quote',
  'POST /bonds/quote': 'servicing',
  'GET /bonds/quote/[sessionId]': 'servicing',
  'POST /bonds/quote/[sessionId]/answers': 'servicing',

  // Identity: bind and pay
  'POST /quotes/instant/[submissionId]/bind': 'identity',
  'GET /bind-requests/[id]/financing': 'identity',
  'GET /payments': 'identity',
  'POST /payments/[id]/checkout': 'identity',
  // Carrier payment history and receipts of a carrier-serviced policy.
  'GET /policies/[id]/payments': 'identity',
  'GET /policies/[id]/payments/[paymentId]/receipt': 'identity',

  // Servicing
  'POST /api-keys': 'servicing',
  'GET /api-keys': 'servicing',
  'DELETE /api-keys/[id]': 'servicing',
  'PATCH /api-keys/[id]': 'servicing',
  'GET /auth/key': 'servicing',
  'POST /auth/refresh': 'servicing',
  'POST /chat': 'servicing',
  'POST /claims': 'servicing',
  'GET /claims': 'servicing',
  'GET /claims/[id]': 'servicing',
  'POST /coi': 'servicing',
  'GET /coi': 'servicing',
  'GET /companies': 'servicing',
  'POST /documents': 'servicing',
  'GET /documents': 'servicing',
  'GET /documents/[id]': 'servicing',
  'PATCH /documents/[id]': 'servicing',
  'POST /documents/[id]/reprocess': 'servicing',
  'POST /feedback': 'servicing',
  'GET /knowledge/documents/[id]/facts': 'servicing',
  'GET /knowledge/notecards': 'servicing',
  'POST /knowledge/search': 'servicing',
  'POST /leads': 'servicing',
  'POST /legal/terms/accept': 'servicing',
  // Partner self-serve API (spec 2026-11-22-partner-self-serve-onboarding-design.md D3).
  // A partner secret key (dlg_sbx_ / dlg_live_); the v1 key regex never parses one.
  'GET /partner/customers': 'servicing',
  'POST /partner/customers': 'servicing',
  'POST /partner/quotes': 'servicing',
  'GET /partner/quotes/[id]': 'servicing',
  'POST /partner/quotes/[id]/request-bind': 'servicing',
  'POST /partner/hosted-links': 'servicing',
  'POST /partner/embed-tokens': 'servicing',
  'POST /partner/webhook-endpoints': 'servicing',
  'DELETE /partner/webhook-endpoints': 'servicing',
  'POST /partner/webhook-endpoints/[id]/test': 'servicing',
 // Customer actions: the hosted MCP's customer tools for the key's own
  // company (app/services/v1-actions, spec 2026-11-10-cli-customer-parity-design.md).
  'POST /actions/[name]': 'servicing',
  // Partner-scoped API (docs/features/partner-scoped-api.md): a partner secret key
  // (dlg_sbx_ / dlg_live_) that carries the partner's scope; never the full catalog.
  'GET /partner/scope': 'servicing',
  'PUT /partner/scope': 'servicing',
  'PATCH /partner/scope': 'servicing',
  'GET /partner/schema': 'servicing',
  'GET /partner/mapping': 'servicing',
  'POST /partner/mapping': 'servicing',
  'POST /partner/records': 'servicing',
  'DELETE /partner/records/[externalRef]': 'servicing',
  // Licensing renewal partner API (spec 2026-11-05-licensing-partner-api-design.md D11).
  'GET /licensing/licensees': 'servicing',
  'POST /licensing/licensees': 'servicing',
  'GET /licensing/licensees/[id]': 'servicing',
  'PATCH /licensing/licensees/[id]': 'servicing',
  'DELETE /licensing/licensees/[id]': 'servicing',
  'GET /licensing/licensees/[id]/readiness': 'servicing',
 'POST /licensing/licensees/[id]/identity-link': 'servicing',
  'POST /licensing/submitter-link': 'servicing',
  'GET /licensing/producers/[npn]/pdb-licenses': 'servicing',
  'POST /licensing/producers/[npn]/pdb-licenses': 'servicing',
  'POST /licensing/licensees/import': 'servicing',
  // Client orgs (spec 2026-11-11-licensing-partner-account-types-design.md D2).
  'GET /licensing/client-orgs': 'servicing',
  'POST /licensing/client-orgs': 'servicing',
  'GET /licensing/client-orgs/[id]': 'servicing',
  'PATCH /licensing/client-orgs/[id]': 'servicing',
  'DELETE /licensing/client-orgs/[id]': 'servicing',
  'GET /licensing/renewals': 'servicing',
  'POST /licensing/renewals': 'servicing',
  'GET /licensing/renewals/[id]': 'servicing',
  'POST /licensing/renewals/[id]/approve-fee': 'servicing',
  'POST /licensing/renewals/[id]/cancel': 'servicing',
  'GET /licensing/renewals/[id]/receipt': 'servicing',
  'GET /licensing/batches/[id]': 'servicing',
  'GET /licensing/receipts': 'servicing',
  'GET /licensing/webhooks': 'servicing',
  'POST /licensing/webhooks': 'servicing',
  'DELETE /licensing/webhooks/[id]': 'servicing',
  'POST /licensing/webhooks/[id]/rotate': 'servicing',
  'GET /licensing/webhooks/[id]/deliveries': 'servicing',
  'GET /licensing/events': 'servicing',
  // Licensing partner audit trail (spec 2026-11-10-licensing-partner-audit-trail-design.md A5).
  'GET /licensing/audit': 'servicing',
  'GET /licensing/licensees/[id]/attestations': 'servicing',
  // Agency CE and training compliance (docs/features/agency-compliance.md).
  'GET /licensing/ce/requirements': 'servicing',
  'POST /licensing/ce/requirements': 'servicing',
  'GET /licensing/ce/requirements/[id]': 'servicing',
  'DELETE /licensing/ce/requirements/[id]': 'servicing',
  'POST /licensing/ce/requirements/[id]/completions': 'servicing',
  'GET /licensing/training/assignments': 'servicing',
  'POST /licensing/training/assignments': 'servicing',
  'GET /licensing/training/assignments/[id]': 'servicing',
  'POST /licensing/training/assignments/[id]/complete': 'servicing',
  'POST /licensing/training/assignments/[id]/cancel': 'servicing',
  'GET /licensing/compliance/exceptions': 'servicing',
  'GET /licensing/compliance/notices': 'servicing',
  'POST /licensing/compliance/sweep': 'servicing',
  'POST /onboarding-tokens': 'servicing',
  'GET /onboarding-tokens': 'servicing',
  'DELETE /onboarding-tokens/[id]': 'servicing',
  'GET /onboarding/state': 'servicing',
  'GET /onboarding/status': 'servicing',
  'POST /onboarding/upload-link': 'servicing',
  'GET /policies': 'servicing',
  'GET /policies/[id]': 'servicing',
  'POST /policies/[id]/cancellation': 'servicing',
  // Live carrier reads through the carrier servicing dispatch (app/services/carrier-servicing/).
  'GET /policies/[id]/carrier-status': 'servicing',
  'GET /policies/[id]/carrier-documents': 'servicing',
  'GET /policies/[id]/payment-plans': 'servicing',
  'GET /policy-cancellations/[id]': 'servicing',
  'POST /policy-cancellations/[id]/sign': 'servicing',
  'POST /quotes': 'servicing',
  'GET /quotes': 'servicing',
  'GET /quotes/[id]': 'servicing',
  'DELETE /quotes/[id]': 'servicing',
  'POST /sov': 'servicing',
  'GET /sov': 'servicing',
  'GET /sov/[id]': 'servicing',
  'GET /usage/daily': 'servicing',
  'GET /usage/rate-limits': 'servicing',
  'GET /usage/summary': 'servicing',
  // Browser Agent API (docs/features/browser-agent-api.md): a keyed,
  // capped, metered surface, so servicing. Needs the browser:run scope too.
  'POST /browser/tasks': 'servicing',
  'GET /browser/tasks/[id]': 'servicing',
  'GET /browser/tasks/[id]/artifacts': 'servicing',
  'POST /browser/tasks/[id]/cancel': 'servicing',
});

/** Tier of a CLI command path, or undefined when the table lacks it. */
export function cliCommandTier(path: string): AccessTier | undefined {
  return CLI_COMMAND_TIERS[path.trim().replace(/\s+/g, ' ')];
}

/** True when the tier runs without a key (none or quote). */
export function isKeylessTier(tier: AccessTier | undefined): boolean {
  return tier === 'none' || tier === 'quote';
}

/**
 * The machine-readable refusal for a keyless call to an identity or servicing
 * command. One shape for the CLI envelope, the stdio MCP tool result and the
 * keyless API, so an agent learns it once.
 */
export interface KeyRequiredError {
  code: 'api_key_required' | 'verified_email_required';
  tier: 'identity' | 'servicing';
  message: string;
  /** The one command that gets a key (or verifies the email). */
  command: string;
  docs: string;
}

export const AGENT_DOCS_URL = 'https://portal.delegancebrokerage.com/docs/cli';

/**
 * `keylessQuotes` says whether the server has the keyless quote tier on. Only
 * a caller that asked the server (or is the server) passes `true`; the
 * "Quotes are free" sentence is never printed on a guess.
 */
export function keyRequiredError(
  tier: 'identity' | 'servicing',
  what: string,
  opts: { npx?: boolean; keylessQuotes?: boolean } = {},
): KeyRequiredError {
  const command = opts.npx ? GET_KEY_COMMAND_NPX : GET_KEY_COMMAND;
  const free = opts.keylessQuotes === true;
  if (tier === 'identity') {
    return {
      code: 'verified_email_required',
      tier,
      message:
        `${what} needs a verified email. ${free ? 'Quotes are free and need no key; binding' : 'Binding'} and paying need an account. ` +
        `Run "${command}": it confirms the email and carries your quote into the new account.`,
      command,
      docs: AGENT_DOCS_URL,
    };
  }
  return {
    code: 'api_key_required',
    tier,
    message:
      `${what} is servicing and needs an API key. ${free ? 'Quotes are free and need no key. ' : ''}` +
      `Run "${command}" to get a key, or set DELEGANCE_API_KEY.`,
    command,
    docs: AGENT_DOCS_URL,
  };
}

// ---------------------------------------------------------------------------
// Keyless limits. The server enforces them (app/services/keyless/limits.ts);
// they live here so the CLI, the agent guide and the docs print the same
// numbers the server counts. Every cap is per rolling 24 hours.
// ---------------------------------------------------------------------------

export type KeylessLimitKind = 'appetite' | 'indicative' | 'needs' | 'carrier_session' | 'carrier_submit' | 'upload' | 'capability';

export interface KeylessLimit {
  /** Per anonymous install id (the CLI stores it in ~/.delegance). */
  perInstall: number;
  /** Per client IP. */
  perIp: number;
  /** Across every keyless caller. Null: no global cap beyond the server's own. */
  global: number | null;
  /**
   * Per coverage line (GL, WC, BOP, cyber...) across every keyless caller.
   * Absent or null: no per-line cap. A call that touches several lines counts
   * against each one.
   */
  perProduct?: number | null;
}

/**
 * Real carrier calls get the tightest caps. CoverForce publishes no per-call
 * price to us and has not confirmed a production rate limit; what binds us is
 * the 4-in-flight request gate (coverforce-request-gate.ts) and the existing
 * 50-a-day v1 carrier-spend cap (API_QUOTE_DAILY_CAP). Alex, 2026-11-10, at
 * the prod arming: 5 keyless carrier submits a day across all callers, and at
 * most 2 of them for any one coverage line. Sessions call CoverForce appetite
 * and question endpoints but file nothing, so they get a looser cap than
 * submits. See docs/features/keyless-quote-tier.md.
 */
export const KEYLESS_LIMITS: Readonly<Record<KeylessLimitKind, KeylessLimit>> = Object.freeze({
  appetite: { perInstall: 30, perIp: 60, global: 2000 },
  indicative: { perInstall: 30, perIp: 60, global: 2000 },
  needs: { perInstall: 100, perIp: 200, global: null },
  carrier_session: { perInstall: 5, perIp: 10, global: 60 },
  carrier_submit: { perInstall: 2, perIp: 4, global: 5, perProduct: 2 },
  upload: { perInstall: 10, perIp: 20, global: 500 },
  // The capability check reads memory only (docs/features/capability-catalog.md).
  capability: { perInstall: 500, perIp: 2000, global: 200000 },
});

/** Per-quote document caps on the keyless tier. */
export const KEYLESS_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const KEYLESS_UPLOAD_MAX_FILES_PER_QUOTE = 5;
export const KEYLESS_UPLOAD_CONTENT_TYPES: readonly string[] = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
];

/** Headers the CLI and SDK send so prod logs can count agent-driven usage. */
export const INSTALL_ID_HEADER = 'X-Delegance-Install-Id';
export const AGENT_HEADER = 'X-Delegance-Agent';

/** `dlgi_` + 32 lowercase hex: the anonymous install id format. */
export const INSTALL_ID_RE = /^dlgi_[0-9a-f]{32}$/;
