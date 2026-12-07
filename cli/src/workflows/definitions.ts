/**
 * Customer workflows: common jobs as a chain of existing CLI commands.
 *
 * A step's `argv` is an argument array, never a shell string. Tokens:
 *   {name}          a required value: a --param, or an output of an earlier step
 *   --flag={name?}  dropped whole when `name` has no value
 * `produces` names values a step's JSON output carries (first path that has
 * one wins), for later steps.
 *
 * Kinds: `read` runs by itself; `act` changes something (files, binds, pays,
 * signs, invites, requests) and runs only with `--confirm <step>`; `manual`
 * is something the person does (answer questions, sign, send a file) and is
 * marked done with `--done <step>`. Nothing here emails a carrier or market:
 * an endorsement or a renewal acceptance is a request Delegance staff send.
 */

export type StepKind = 'read' | 'act' | 'manual';

export interface WorkflowStep {
  id: string;
  title: string;
  kind: StepKind;
  argv?: string[];
  /** Value name -> paths into the step's JSON `data`, first match wins. */
  produces?: Record<string, string[]>;
  /** A read step whose failure does not stop the workflow (a feature off here, say). */
  optional?: boolean;
  /** Skip the step when this value is missing, instead of waiting for it. */
  skipUnless?: string;
  /** What the person does, for a manual step. */
  instruction?: string;
}

export interface WorkflowParam {
  name: string;
  description: string;
  required?: boolean;
}

export interface Workflow {
  name: string;
  title: string;
  /** One line: who it is for and what it ends with. */
  summary: string;
  version: number;
  params: WorkflowParam[];
  steps: WorkflowStep[];
}

export const WORKFLOWS: readonly Workflow[] = [
  {
    name: 'get-insured',
    title: 'Get insured from nothing',
    summary: 'What carriers need, an indicative price, real carrier quotes, then bind and pay.',
    version: 3,
    params: [
      { name: 'coverage', description: 'Coverages, comma-separated: gl, wc, bop, cyber, pl, auto, property, umbrella', required: true },
      { name: 'state', description: 'Two-letter state', required: true },
      { name: 'description', description: 'What the business does, one sentence' },
      { name: 'business', description: 'Legal business name (for the real quote)' },
      { name: 'street', description: 'Street address' },
      { name: 'city', description: 'City' },
      { name: 'zip', description: 'ZIP code' },
      { name: 'employees', description: 'Employees band: 0, 1, 2-10, 11-25, 26-50, 51-100, 100-499, 500+' },
      { name: 'revenue', description: 'Annual revenue in USD' },
      { name: 'answers_file', description: "JSON file answering the carriers' questions (question id -> value)" },
      { name: 'offer_id', description: 'The offer to bind, from the quote table' },
      { name: 'payment_id', description: 'The payment request to pay, from "delegance billing"' },
    ],
    steps: [
      { id: 'needs', title: 'What carriers need, and the documents that answer it', kind: 'read', argv: ['quote', 'needs', '--coverage', '{coverage}'] },
      { id: 'indicative', title: 'Appetite and an indicative premium range', kind: 'read', argv: ['quote', 'indicative', '--coverage', '{coverage}', '--state', '{state}', '--description={description?}', '--revenue={revenue?}'] },
      {
        // With --json and no answers file, start returns once the questions
        // are ready and files nothing, so "answers" always has them.
        id: 'start', title: 'Start a real carrier quote (files nothing yet)', kind: 'act',
        argv: ['quote', 'start', '--coverage', '{coverage}', '--business', '{business}', '--state', '{state}', '--street', '{street}', '--city', '{city}', '--zip', '{zip}', '--description={description?}', '--employees={employees?}', '--revenue={revenue?}', '--no-wait'],
        produces: { quote_id: ['quoteId', 'submissionId'], session_version: ['sessionVersion'] },
      },
      { id: 'answers', title: "Answer the carriers' questions", kind: 'manual', instruction: 'Write the answers to the questions "start" returned into a JSON file (question id -> value), then pass --param answers_file=<file>.' },
      // Waits for carriers to price (up to its timeout), so "compare" reads offers, not a quote still in progress.
      { id: 'submit', title: 'File the answers with carriers and wait for premiums', kind: 'act', argv: ['quote', 'submit', '{quote_id}', '--answers', '{answers_file}', '--session-version={session_version?}'] },
      { id: 'compare', title: 'Compare the premiums carriers returned', kind: 'read', argv: ['quote', 'status', '{quote_id}', '--wait'] },
      { id: 'account', title: 'Verify an email (binding needs an account; signup carries this quote)', kind: 'manual', instruction: 'If this machine has no API key, run "delegance signup --email <work email> --first <first> --last <last> --accept-terms" and click the email link. Then mark this step done.' },
      { id: 'bind', title: 'Bind the chosen offer', kind: 'act', argv: ['bind', '{quote_id}', '{offer_id}', '--attest'] },
      { id: 'pay', title: 'Open the checkout link for the premium (or finance it)', kind: 'act', argv: ['pay', '{payment_id}'] },
      { id: 'paid', title: 'Pay on the checkout page', kind: 'manual', instruction: 'The link from "pay" opens the checkout; nothing is charged until the person pays there. Mark this step done once "delegance billing" shows the payment paid.' },
    ],
  },
  {
    name: 'coi-for-contract',
    title: 'A certificate of insurance for a contract',
    summary: "Check the contract's requirements against your policies, find gaps, issue the COI and send it to the holder.",
    version: 2,
    params: [
      { name: 'holder', description: 'Certificate holder name, as the contract names it', required: true },
      { name: 'required_coverages', description: 'Coverages the contract requires, comma-separated' },
      { name: 'required_limits', description: 'Limits the contract requires, JSON object' },
      { name: 'required_endorsements', description: 'Endorsements the contract requires, comma-separated' },
      { name: 'policies', description: 'Policy ids to put on the certificate (from "delegance policy list")' },
      { name: 'holder_address', description: "Holder's street address" },
    ],
    steps: [
      { id: 'bor', title: 'Broker of record on file (needed before a COI)', kind: 'read', argv: ['bor', 'status'], optional: true },
      { id: 'analyze', title: "Check the contract's requirements against your policies", kind: 'read', argv: ['coi', 'analyze', '--holder-name', '{holder}', '--required-coverages={required_coverages?}', '--required-limits={required_limits?}', '--required-endorsements={required_endorsements?}'] },
      { id: 'policies', title: 'Your active policies', kind: 'read', argv: ['policy', 'list'] },
      {
        id: 'review', title: 'Review the requirement check before issuing', kind: 'manual',
        instruction: 'Read the "analyze" result. If it shows any gap (a missing coverage, a low limit, a missing endorsement), stop here: a certificate cannot fix a gap. Fix it with the policy-change workflow, then start this one over with "delegance workflow reset coi-for-contract". Mark this step done only when "analyze" shows no gaps.',
      },
      { id: 'save-check', title: 'Save the requirement check (re-run it after a renewal)', kind: 'act', argv: ['coi', 'check', 'save', '{holder}', '--required-coverages={required_coverages?}', '--required-limits={required_limits?}', '--required-endorsements={required_endorsements?}'] },
      {
        id: 'generate', title: 'Issue the certificate', kind: 'act',
        argv: ['coi', 'generate', '--holder-name', '{holder}', '--holder-address={holder_address?}', '--policies', '{policies...}'],
        produces: { download_url: ['downloadUrl'], coi_id: ['coiId'] },
      },
      { id: 'send', title: 'Send the certificate to the holder', kind: 'manual', instruction: 'Send the PDF at the download URL from "generate" to the certificate holder.' },
    ],
  },
  {
    name: 'policy-change',
    title: 'Add a location, vehicle or employee change',
    summary: 'Check what is on file, request the endorsement (Delegance staff send it to the carrier) and track it.',
    version: 1,
    params: [
      { name: 'change', description: 'add_location, add_vehicle, add_class_code, additional_insured, limit_increase, change_operations_description, ...', required: true },
      { name: 'details', description: 'The change as JSON, keyed for its type: add_location {"location_address"}, add_vehicle {"vehicle_vin"}, add_class_code {"class_code"}, additional_insured {"additional_insured_name"}, limit_increase {"new_limit"}', required: true },
      { name: 'policy_type', description: 'Which policy, e.g. general_liability, commercial_auto, workers_comp' },
      { name: 'effective_date', description: 'YYYY-MM-DD' },
      { name: 'reason', description: 'Why, one line' },
    ],
    steps: [
      { id: 'profile', title: 'The company profile on file', kind: 'read', argv: ['company', 'profile'] },
      { id: 'addresses', title: 'Addresses on file', kind: 'read', argv: ['company', 'addresses'] },
      { id: 'request', title: 'Request the endorsement', kind: 'act', argv: ['endorsement', 'request', '{change}', '--details', '{details}', '--policy-type={policy_type?}', '--effective-date={effective_date?}', '--reason={reason?}'] },
      { id: 'track', title: 'Track it', kind: 'read', argv: ['endorsement', 'list'] },
    ],
  },
  {
    name: 'renewal-review',
    title: 'Renewal review',
    summary: 'What renews, the proposals prepared for you, a comparison, then accept in the portal.',
    version: 1,
    params: [{ name: 'days', description: 'Look this many days ahead (default 90)' }],
    steps: [
      { id: 'renewing', title: 'What renews and when', kind: 'read', argv: ['renewal', 'info', '--days-until-renewal={days?}'] },
      { id: 'proposals', title: 'Renewal proposals', kind: 'read', argv: ['renewal', 'proposals'], optional: true },
      { id: 'compare', title: 'Compare the options', kind: 'read', argv: ['coverage', 'compare', '--comparison-type', 'quotes'], optional: true },
      { id: 'link', title: 'A link to the renewals page', kind: 'read', argv: ['portal', '--custom-path', '/portal/renewals'], produces: { url: ['result.login_url', 'result.url'] } },
      { id: 'accept', title: 'Accept the renewal', kind: 'manual', instruction: 'Accept the proposal you chose on the renewals page (the link from "link"). Delegance staff then bind it with the carrier.' },
    ],
  },
  {
    name: 'switch-broker',
    title: 'Switch brokers to Delegance',
    summary: 'Broker of record status, send the agreement for signature, confirm it.',
    version: 2,
    params: [
      { name: 'signer_name', description: 'Who signs for the company' },
      { name: 'signer_title', description: 'Their title' },
    ],
    steps: [
      { id: 'status', title: 'Broker of record status', kind: 'read', argv: ['bor', 'status'] },
      { id: 'sign', title: 'Send the agreement for signature', kind: 'act', argv: ['bor', 'sign', '--signer-name={signer_name?}', '--signer-title={signer_title?}'] },
      { id: 'signed', title: 'The signer signs', kind: 'manual', instruction: 'The signer opens the signing link and signs. Then mark this step done.' },
      { id: 'recheck', title: 'Read the agreement status again', kind: 'read', argv: ['bor', 'status'] },
      { id: 'on-file', title: 'Confirm the agreement shows signed', kind: 'manual', instruction: 'The "recheck" result is saved from when the run passed it and does not refresh. Run "delegance bor status" for the current status, and mark this step done only when it shows the agreement signed. If it still shows pending, the signer has not finished; check again later.' },
    ],
  },
  {
    name: 'bond',
    title: 'A bond for a contract or license',
    summary: 'Find the bond, start the quote, answer its questions, read the premium.',
    version: 1,
    params: [
      { name: 'state', description: 'Two-letter state', required: true },
      { name: 'bond', description: 'Bond name or keyword, e.g. "notary", "contractor license"' },
      { name: 'entity_id', description: 'Exact bond id, when known' },
      { name: 'answers_file', description: "JSON file answering the bond's questions" },
    ],
    steps: [
      { id: 'find', title: 'Find the bond', kind: 'read', argv: ['bond', 'find', '--state', '{state}', '--keyword={bond?}'], optional: true },
      { id: 'quote', title: 'Start the bond quote', kind: 'act', argv: ['bond', 'quote', '--state', '{state}', '--bond={bond?}', '--entity-id={entity_id?}'], produces: { session_id: ['sessionId', 'session_id'] } },
      { id: 'answers', title: "Answer the bond's questions", kind: 'manual', instruction: 'Write the answers to the questions "quote" returned into a JSON file, then pass --param answers_file=<file>.' },
      { id: 'answer', title: 'Submit the answers (starts pricing)', kind: 'act', argv: ['bond', 'answer', '{session_id}', '--answers', '{answers_file}'] },
      { id: 'status', title: 'Premium and the surety link', kind: 'read', argv: ['bond', 'status', '{session_id}'] },
    ],
  },
  {
    name: 'claim',
    title: 'Report and track a claim',
    summary: 'Optionally check coverage for the kind of loss, file the claim, track it.',
    version: 1,
    params: [
      { name: 'description_file', description: 'File describing what happened', required: true },
      { name: 'date', description: 'When it happened, YYYY-MM-DD' },
      { name: 'policy', description: 'Policy id, if known' },
      { name: 'question', description: 'A coverage question in general terms (no names or injuries)' },
    ],
    steps: [
      { id: 'coverage', title: 'Is this kind of loss covered?', kind: 'read', argv: ['coverage', 'scenario', '{question}'], skipUnless: 'question', optional: true },
      { id: 'file', title: 'File the claim', kind: 'act', argv: ['claim', 'file', '--description-file', '{description_file}', '--date={date?}', '--policy={policy?}'], produces: { claim_id: ['claimId'] } },
      { id: 'track', title: 'Track it', kind: 'read', argv: ['claim', 'status', '{claim_id}'] },
    ],
  },
  {
    name: 'add-teammate',
    title: 'Add a teammate and set their role',
    summary: 'Invite a teammate (owner or admin), confirm the invite, change a role.',
    version: 1,
    params: [
      { name: 'email', description: "The teammate's work email", required: true },
      { name: 'role', description: 'admin, member or viewer (default member)' },
      { name: 'first_name', description: 'First name' },
      { name: 'last_name', description: 'Last name' },
      { name: 'user_id', description: 'For a role change: the member id from "team list"' },
      { name: 'new_role', description: 'For a role change: owner, admin, member or viewer' },
    ],
    steps: [
      { id: 'team', title: 'The team today', kind: 'read', argv: ['team', 'list'] },
      { id: 'invite', title: 'Invite the teammate', kind: 'act', argv: ['team', 'invite', '{email}', '--role={role?}', '--first-name={first_name?}', '--last-name={last_name?}'] },
      { id: 'pending', title: 'Confirm the invite is pending', kind: 'read', argv: ['team', 'list', '--include-pending', 'true'] },
      { id: 'role', title: "Change a member's role", kind: 'act', argv: ['team', 'role', '{user_id}', '{new_role}'], skipUnless: 'new_role' },
    ],
  },
  {
    name: 'pay-premium',
    title: 'Pay or finance a premium',
    summary: 'What is owed, a financing offer, then pay.',
    version: 2,
    params: [
      { name: 'bind_request_id', description: 'For a financing offer: the bind request id' },
      { name: 'payment_id', description: 'The payment request to pay' },
    ],
    steps: [
      { id: 'owed', title: 'What is owed', kind: 'read', argv: ['billing'] },
      { id: 'invoices', title: 'Invoices', kind: 'read', argv: ['billing', 'invoices'], optional: true },
      { id: 'financing', title: 'Premium financing offer', kind: 'read', argv: ['billing', 'financing', '{bind_request_id}'], skipUnless: 'bind_request_id', optional: true },
      { id: 'pay', title: 'Open the checkout link (never charges by itself)', kind: 'act', argv: ['pay', '{payment_id}'] },
      { id: 'paid', title: 'Pay on the checkout page', kind: 'manual', instruction: 'Pay on the page the link from "pay" opens. Mark this step done once "delegance billing" shows the payment paid.' },
    ],
  },
];

export function findWorkflow(name: string): Workflow | undefined {
  return WORKFLOWS.find((w) => w.name === name);
}
