/**
 * Where each customer action lives in the command tree. The arguments come
 * from the hosted tool's published schema (schemas.generated.ts); this file
 * only names the command path, the positional arguments and, where a flag
 * name would read badly, nothing else. A test fails when an action the API
 * serves has no row here, or a row names an action it does not serve.
 */

export interface ActionCommand {
  /** The hosted tool name, which is also the API action name and the stdio MCP tool name. */
  action: string;
  /** Command path under `delegance`, e.g. `team invite`. */
  path: string;
  /** Schema properties taken as positional arguments, in order. */
  positional?: string[];
  /** One line for --help. Defaults to the generated title. */
  summary?: string;
  /** True for an action that changes something (sent, saved, invited). */
  acts?: boolean;
}

export const ACTION_COMMANDS: readonly ActionCommand[] = [
  // Coverage questions about your own policies
  { action: 'search_policy_coverage_details', path: 'coverage search', positional: ['search_query'], summary: 'Search your policies for what a coverage covers' },
  { action: 'search_policy_exclusions', path: 'coverage exclusions', positional: ['policy_type'], summary: 'Read the exclusions of one policy type' },
  { action: 'explain_insurance_term', path: 'coverage explain', positional: ['term'], summary: 'Explain an insurance term in plain words' },
  { action: 'get_coverage_recommendations', path: 'coverage recommend', summary: 'Coverage gaps and recommendations for the company' },
  { action: 'compare_policy_options', path: 'coverage compare', summary: 'Compare carriers, coverage levels or quotes' },
  { action: 'analyze_claims_scenario', path: 'coverage scenario', positional: ['coverage_question'], summary: 'Would a kind of loss be covered? (no personal or injury detail)' },
  { action: 'calculate_insurance_costs', path: 'coverage costs', summary: 'Total premium, by policy type, carrier or line' },
  { action: 'explore_policy_relationships', path: 'coverage relationships', positional: ['policy_id'], summary: 'Documents, endorsements and requirements linked to a policy' },
  { action: 'check_regulatory_compliance', path: 'compliance check', summary: 'Required coverages for a state, industry or contract' },
  { action: 'wc_state_market', path: 'compliance wc-market', positional: ['states'], summary: "Workers' comp market type per state (monopolistic state funds)" },
  { action: 'gov_law_search', path: 'legal search', positional: ['query'], summary: 'Search official statutes, regulations and agency guidance' },

  // Quoting reads
  { action: 'list_available_coverages', path: 'quote coverages', summary: 'Coverage lines you can request' },
  { action: 'get_quote_questions', path: 'quote questions', positional: ['coverage_type'], summary: 'The questions a brokered quote request asks' },
  { action: 'get_quote_gap_report', path: 'quote gaps', summary: 'What is still missing before a quote can be filed' },

  // Endorsements: Delegance staff send the request to the carrier
  { action: 'list_endorsement_requests', path: 'endorsement list', summary: 'Your endorsement requests' },
  { action: 'get_endorsement_status', path: 'endorsement status', positional: ['endorsement_id'], summary: 'One endorsement request' },
  { action: 'request_endorsement', path: 'endorsement request', positional: ['endorsement_type'], summary: 'Request a policy change: add a location, vehicle, insured or class (Delegance staff send it)', acts: true },

  // Renewals
  { action: 'get_policy_renewal_information', path: 'renewal info', summary: 'What renews and when' },
  { action: 'list_renewal_proposals', path: 'renewal proposals', summary: 'Renewal proposals prepared for you' },

  // Broker of record
  { action: 'get_bor_status', path: 'bor status', summary: 'Broker of record agreement status' },
  { action: 'initiate_bor_signing', path: 'bor sign', summary: 'Send the broker of record agreement for signature', acts: true },

  // Team: owner or admin
  { action: 'list_org_members', path: 'team list', summary: 'Teammates and pending invites' },
  { action: 'invite_org_member', path: 'team invite', positional: ['email'], summary: 'Invite a teammate (owner or admin)', acts: true },
  { action: 'remove_org_member', path: 'team remove', positional: ['target_user_id'], summary: 'Remove a teammate (owner or admin)', acts: true },
  { action: 'change_org_member_role', path: 'team role', positional: ['target_user_id', 'new_role'], summary: "Change a teammate's role (owner or admin)", acts: true },

  // Company facts
  { action: 'get_company_profile', path: 'company profile', summary: 'The company profile on file' },
  { action: 'list_company_addresses', path: 'company addresses', summary: 'Addresses on file' },
  { action: 'list_company_contacts', path: 'company contacts', summary: 'Contacts on file' },
  { action: 'update_company_info', path: 'company update', summary: 'Update company facts (revenue, employees, description, ...)', acts: true },
  { action: 'add_subsidiary', path: 'company add-subsidiary', positional: ['subsidiary_name'], summary: 'Add a subsidiary', acts: true },

  // ACORD form data
  { action: 'list_acord_form_data', path: 'acord list', summary: 'ACORD form data on file' },
  { action: 'update_acord_form_data', path: 'acord update', positional: ['form_name'], summary: 'Update ACORD form fields', acts: true },

  // Documents
  { action: 'list_document_types', path: 'doc types', summary: 'Document types on file' },
  { action: 'read_document_extracted_fields', path: 'doc fields', summary: 'Read extracted fields from a document' },
  { action: 'get_document_extracted_details', path: 'doc details', positional: ['document_id'], summary: 'Everything extracted from one document' },
  { action: 'get_document_table_of_contents', path: 'doc toc', positional: ['document_id'], summary: "A document's table of contents" },
  { action: 'search_document_sections', path: 'doc search', positional: ['query'], summary: 'Search inside your documents' },
  { action: 'fetch_document_pages', path: 'doc pages', positional: ['file_name'], summary: 'Read pages of a document' },
  { action: 'correct_document_extracted_field', path: 'doc correct', positional: ['document_id', 'field_name', 'corrected_value'], summary: 'Correct a field we extracted', acts: true },

  // Certificates of insurance
  { action: 'analyze_coi_requirements', path: 'coi analyze', summary: "Check a contract's insurance requirements against your policies" },
  { action: 'get_coi_history', path: 'coi history', summary: 'Certificates issued so far' },
  { action: 'list_coi_requirement_checks', path: 'coi check list', summary: 'Saved requirement checks' },
  { action: 'get_coi_requirement_check', path: 'coi check get', positional: ['check_id'], summary: 'One saved requirement check' },
  { action: 'save_coi_requirement_check', path: 'coi check save', positional: ['holder_name'], summary: 'Save a requirement check for a certificate holder', acts: true },
  { action: 'rerun_coi_requirement_check', path: 'coi check rerun', positional: ['check_id'], summary: 'Re-run a saved check against current policies', acts: true },

  // Billing and financing
  { action: 'get_billing_status', path: 'billing status', summary: 'Billing status' },
  { action: 'list_invoices', path: 'billing invoices', summary: 'Invoices' },
  { action: 'get_financing_offer', path: 'billing financing', positional: ['bind_request_id'], summary: 'Premium financing offer for a bind request' },

  // Bonds discovery
  { action: 'bond_finder_links', path: 'bond find', summary: 'Find the bond a license or contract needs' },
  { action: 'suggest_bonds', path: 'bond suggest', summary: 'Bonds your business likely needs' },
  { action: 'get_bond_requirements', path: 'bond requirements', summary: 'Bond requirements on file' },
  { action: 'bond_scan_results', path: 'bond scan', summary: 'Results of your bond scan' },

  // Meetings and the portal
  { action: 'schedule_meeting', path: 'meeting schedule', summary: 'Get a link to book time with your broker', acts: true },
  { action: 'get_portal_login', path: 'portal', positional: ['destination'], summary: 'A link that opens the portal on a page' },
];

/** The CLI path of an action, or undefined. */
export function cliPathFor(action: string): string | undefined {
  return ACTION_COMMANDS.find((c) => c.action === action)?.path;
}
