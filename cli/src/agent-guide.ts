/**
 * `delegance agent-guide`: how to drive this CLI, written for an LLM. Compact
 * on purpose: an agent reads it once per session. The command list and the
 * limits come from the shared tier table, so the guide cannot drift from what
 * the server enforces.
 */

import { CLI_COMMAND_TIERS, KEYLESS_LIMITS, KEYLESS_UPLOAD_MAX_FILES_PER_QUOTE, type AccessTier } from './access-tiers';
import { ENVELOPE_SCHEMA, EXIT_CODE_DOCS } from './utils/envelope';
import { CLI_VERSION } from './version';
import { SUPPORT_EMAIL } from './support';
import { WORKFLOWS } from './workflows/definitions';
import { ACTION_COMMANDS } from './actions/catalog';

const TIER_LINES: Record<AccessTier, string> = {
  none: 'no credential',
  quote: 'NO API KEY NEEDED (keyless, rate-limited per machine)',
  identity: 'needs a verified email (delegance signup)',
  servicing: 'needs an API key (delegance signup or DELEGANCE_API_KEY)',
};

export function commandsByTier(): Record<AccessTier, string[]> {
  const out: Record<AccessTier, string[]> = { none: [], quote: [], identity: [], servicing: [] };
  for (const [cmd, tier] of Object.entries(CLI_COMMAND_TIERS)) out[tier].push(cmd);
  for (const list of Object.values(out)) list.sort();
  return out;
}

export function renderAgentGuide(cli = 'delegance'): string {
  const tiers = commandsByTier();
  const l = KEYLESS_LIMITS;
  return [
    `DELEGANCE CLI ${CLI_VERSION}: AGENT GUIDE`,
    '',
    'WHAT IT DOES: business insurance from the terminal. Carrier appetite, indicative and real instant quotes',
    '(general liability, workers comp, BOP, property, cyber, professional liability, auto, umbrella,',
    'management liability: --coverage ml for D&O + EPL + fiduciary + crime, or dno, epl, fiduciary, crime),',
    'binding, certificates of insurance (COIs), policies, claims. Delegance is a licensed broker.',
    '',
    'RULES',
    `- Always pass --json. stdout is exactly one JSON document, schema "${ENVELOPE_SCHEMA}":`,
    '  {"ok":true,"command":"quote start","data":{...}}  or',
    '  {"ok":false,"command":"...","error":{"code","message","hint","missing":[flags],"fix":"command","traceId"},"exitCode":N}',
    '- Human text goes to stderr. The CLI never prompts without a terminal: a missing answer fails with',
    '  exit 2 and error.missing naming the flags to pass.',
    '- Quotes are free and need NO API key. Bind and pay need a verified email. Servicing (COIs, policies,',
    '  endorsements, claims, cancellations, renewals, documents, account data) needs an API key.',
    `- To get a key: ${cli} signup --email <e> --first <f> --last <l> --accept-terms ... (the user clicks an email link).`,
    '',
    'EXIT CODES',
    ...EXIT_CODE_DOCS.map(([code, name, what]) => `  ${String(code).padEnd(3)} ${name.padEnd(13)} ${what}`),
    '',
    'QUOTE FLOW (no key)',
    `1. ${cli} quote needs --coverage gl,wc --json`,
    '   Returns the open fields and the documents that answer them (dec pages, loss runs, SOV, payroll or WC',
    '   audit, vehicle schedule, contracts with insurance requirements), each with likely file names,',
    '   keywords and what to extract.',
    '2. GATHER: ask your user before you read any private file, and say which files. Search only where your',
    '   user already gave you access; Delegance never reads the disk. Leave out what you cannot find; never',
    '   guess. Never send tax ids, SSNs, dates of birth or driver license numbers.',
    '   Write answers.json: [{"field":"annual_revenue","value":"1200000","source":{"kind":"file","name":"2025 P&L.pdf","page":"1"}}]',
    '   source.kind is file | user | web | other. Your answers are labelled agent-supplied and cited on the quote.',
    `3. ${cli} quote indicative --coverage gl --state TX --description "commercial bakery" --json`,
    '   Optional. Appetite per line, and a premium range where enough comparable quotes are on record (often',
    '   none yet: premiumRange null). Never bindable. data.next.command is the real quote for this business.',
    '   naics.source "assumed" means the class is a best fit: confirm it with your user or pass --naics.',
    `4. ${cli} quote start --coverage gl --business "Acme Bakery LLC" --description "commercial bakery" \\`,
    '     --employees 2-10 --street "1 Main St" --city Austin --state TX --zip 78701 \\',
    '     --agent-answers answers.json --json',
    '   Real carrier quote. Returns data.quoteId and the carriers\' questions (with prefill from your answers).',
    `5. ${cli} quote submit <quoteId> --answers answers-to-questions.json --json   (question id -> value)`,
    `6. ${cli} quote status <quoteId> --wait --json   (premiums; every quote shows bindable:false until signup)`,
    `7. Optional: ${cli} doc upload <file> --quote <quoteId> --json  (max ${KEYLESS_UPLOAD_MAX_FILES_PER_QUOTE} files a quote, 10 MB each)`,
    `8. To bind: ${cli} signup ... carries the quote into the new account (nothing retyped), then`,
    `   ${cli} bind <quoteId> <offerId> --attest --json`,
    '',
    'KEYLESS LIMITS (per machine / per IP, per 24h)',
    `  appetite ${l.appetite.perInstall}/${l.appetite.perIp}, indicative ${l.indicative.perInstall}/${l.indicative.perIp}, needs ${l.needs.perInstall}/${l.needs.perIp},`,
    `  real quote starts ${l.carrier_session.perInstall}/${l.carrier_session.perIp}, real quote submits ${l.carrier_submit.perInstall}/${l.carrier_submit.perIp}, uploads ${l.upload.perInstall}/${l.upload.perIp}.`,
    '  Over a limit: exit 4, error.code keyless_limit_reached, error.fix = the signup command.',
    '',
    'LICENSING RENEWALS (partner accounts, API key with licensing:read and licensing:write)',
    `  ${cli} licensing licensee add --type individual --npn <npn> ... --json  (or --file licensees.json)`,
    `  ${cli} licensing licensee readiness <id> --json, then ${cli} licensing renew --licensee <id...> \\`,
    '    --fee-cap <cents> --authorized-by-name <n> --authorized-by-email <e> --json',
    '  The authorizer is the person who approved the fees: ask, never invent. Sandbox is the default and',
    '  files nothing. Never send SSNs, FEINs, dates of birth, NIPR or other passwords, cards or bank numbers.',
    '  A renewal whose fee is above its cap pauses at action_needed. Only after the user approves a new cap:',
    `  ${cli} licensing approve-fee <renewalId> --fee-cap <cents> --approved-by-name <n> --approved-by-email <e> --json`,
    `  ${cli} licensing pdb <npn> [--fresh] --json: a producer's NIPR PDB licenses and report, for an NPN your account owns.`,
    '',
    'WORKFLOWS (common jobs, step by step; each step is a command above)',
    `  ${cli} workflow list --json, then ${cli} workflow run <name> --param name=value ... --json`,
    '  It runs the reads, stops before a step that acts (files, binds, pays, signs, invites, requests) and',
    '  returns data.next with the exact command. Ask your user, then run it through the workflow with',
    `  ${cli} workflow run <name> --confirm <step> --json. Mark a step your user did with --done <step>.`,
    '  Progress is saved on this machine; running it again resumes.',
    ...WORKFLOWS.map((w) => `  ${w.name.padEnd(17)} ${w.summary}`),
    '',
    'ACCOUNT ACTIONS (API key; the same actions as the Delegance Claude connector, for your own company)',
    '  Every action takes --json and --args-json <json>; flags are the action\'s arguments in kebab case.',
    '  Changes for a carrier (endorsements, renewals) are requests Delegance staff send; nothing emails a carrier.',
    ...ACTION_COMMANDS.map((c) => `  ${cli} ${c.path}`.padEnd(40) + (c.summary ?? '')),
    '',
    'COMMANDS BY CREDENTIAL',
    ...(Object.keys(tiers) as AccessTier[]).map((t) => `  ${TIER_LINES[t]}:\n    ${tiers[t].join(', ')}`),
    '',
    'MCP: run "npx -y @delegance/cli mcp" as a stdio MCP server: the quote tools, one tool per account action',
    '  (same name as the action), and workflow_list / workflow_run.',
    `HELP: ${SUPPORT_EMAIL}, or ${cli} feedback --json.`,
  ].join('\n');
}

/** The same guide as data, for --json. */
export function agentGuideData(): Record<string, unknown> {
  return {
    version: CLI_VERSION,
    envelopeSchema: ENVELOPE_SCHEMA,
    exitCodes: EXIT_CODE_DOCS.map(([code, name, meaning]) => ({ code, name, meaning })),
    tiers: commandsByTier(),
    keylessLimits: KEYLESS_LIMITS,
    gather: {
      askUserFirst: true,
      neverSend: ['tax ids', 'Social Security numbers', 'dates of birth', 'driver license numbers'],
      answerFormat: { field: 'annual_revenue', value: '1200000', source: { kind: 'file', name: '2025 P&L.pdf', page: '1' } },
    },
    workflows: WORKFLOWS.map((w) => ({ name: w.name, title: w.title, summary: w.summary, params: w.params, steps: w.steps.map((st) => ({ id: st.id, kind: st.kind, title: st.title })) })),
    actions: ACTION_COMMANDS.map((c) => ({ command: c.path, mcpTool: c.action, changes: Boolean(c.acts), summary: c.summary ?? '' })),
    guide: renderAgentGuide(),
  };
}
