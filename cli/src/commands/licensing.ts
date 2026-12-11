/**
 * Licensing commands: the licensing renewal partner API from the terminal.
 *
 *   delegance licensing licensee add|list|show|readiness|history
 *   delegance licensing audit [--after <seq>]
 *   delegance licensing renew --licensee <id...> --fee-cap <cents> ...
 *   delegance licensing status <renewalId>
 *   delegance licensing approve-fee <renewalId> --fee-cap <cents> --approved-by-name <n> --approved-by-email <e>
 *   delegance licensing receipts | receipt <renewalId> --out file.pdf
 *   delegance licensing webhook add|list|rm
 *   delegance licensing doctor [--webhook-url <https>] [--listen <port>]
 *
 * Every command needs an API key with the licensing scopes (servicing tier).
 * Sandbox is the default mode: it files nothing and charges nothing. The API
 * refuses SSNs, FEINs, dates of birth, passwords, cards and bank numbers, so
 * none of these commands asks for one.
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { Command } from 'commander';
import { NotFoundError, startWebhookReceiver } from '@delegance/sdk';
import type {
  CreateLicenseeInput,
  DoctorCheck,
  LicensingEventType,
  LicensingMode,
  PdbLicenses,
  QueueRenewalsInput,
  SandboxScenario,
  WebhookReceiver,
} from '@delegance/sdk';
import { getClient, failWith, failUsage, positiveInt } from '../utils/client';
import { success, info, warn, table, json, keyValue, formatDate, formatCurrency } from '../utils/output';
import { isJsonMode } from '../utils/envelope';
import { cliInvocation } from '../utils/invocation';

/**
 * The authorization statement version the server accepts on POST /renewals.
 * Mirrors PARTNER_CONSENT_STATEMENT_VERSION on the server; a new statement
 * text bumps both, and the server answers 400 naming the version it wants.
 */
export const LICENSING_STATEMENT_VERSION = '2026-11-05.v1';

/**
 * The attestation detail contract (`attestation.detailVersion`). Mirrors
 * PARTNER_ATTESTATION_DETAIL_VERSION on the server; an answer set without it
 * reads attestation_version_behind.
 */
export const LICENSING_ATTESTATION_DETAIL_VERSION = '2026-11-10.v1';

/** Court, agency and bankruptcy questions: a yes carries incident_date, jurisdiction and disposition. */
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

const MODES: readonly LicensingMode[] = ['sandbox', 'live'];
const LICENSEE_TYPES = ['individual', 'business'] as const;
const SCENARIOS: readonly SandboxScenario[] = ['complete', 'fee_above_cap', 'fail'];
const EVENT_TYPES: readonly LicensingEventType[] = [
  'renewal.pending_approval',
  'renewal.in_flight',
  'renewal.action_needed',
  'renewal.completed',
  'renewal.canceled',
  'batch.completed',
];

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], flag: string): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    failUsage(`${flag} must be one of ${allowed.join(', ')}, got "${value}"`, [flag]);
  }
  return value as T;
}

function cents(value: number | null | undefined): string {
  return typeof value === 'number' ? formatCurrency(value / 100) : '-';
}

function licenseeName(l: { firstName: string | null; lastName: string | null; businessName: string | null }): string {
  return l.businessName || [l.firstName, l.lastName].filter(Boolean).join(' ') || '-';
}

/**
 * The licensees in a --file: a JSON object (one licensee), an array, or the
 * bulk shape `{ "licensees": [...], "onConflict": "update" }`.
 */
export function readLicenseeFile(path: string): { rows: CreateLicenseeInput[]; bulk: boolean; onConflict?: 'error' | 'update' } {
  if (!existsSync(path)) failUsage(`No file at ${path}`, ['--file']);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    failUsage(`${path} is not valid JSON. Pass a JSON object or an array of objects.`, ['--file']);
  }
  if (Array.isArray(parsed)) return { rows: parsed as CreateLicenseeInput[], bulk: true };
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.licensees)) {
      const oc = obj.onConflict;
      return {
        rows: obj.licensees as CreateLicenseeInput[],
        bulk: true,
        ...(oc === 'error' || oc === 'update' ? { onConflict: oc } : {}),
      };
    }
    return { rows: [obj as unknown as CreateLicenseeInput], bulk: false };
  }
  failUsage(`${path} must hold a JSON object or an array of objects.`, ['--file']);
}

/** One licensee from flags. Only --type and --npn are required. */
export function licenseeFromFlags(o: Record<string, unknown>): CreateLicenseeInput {
  const missing = [...(!o.type ? ['--type'] : []), ...(!o.npn ? ['--npn'] : [])];
  if (missing.length) {
    failUsage(`Pass ${missing.join(' and ')}, or a JSON file with --file.`, missing, `Example: ${cliInvocation()} licensing licensee add --type individual --npn 1234567 --first Pat --last Example`);
  }
  const input: CreateLicenseeInput = {
    licenseeType: oneOf(o.type as string, LICENSEE_TYPES, '--type')!,
    npn: String(o.npn),
  };
  if (o.firstName) input.firstName = String(o.firstName);
  if (o.lastName) input.lastName = String(o.lastName);
  if (o.businessName) input.businessName = String(o.businessName);
  if (o.externalRef) input.externalRef = String(o.externalRef);
  if (o.residentState) input.residentState = String(o.residentState).toUpperCase();
  if (Array.isArray(o.renewStates) && o.renewStates.length) input.renewStates = (o.renewStates as string[]).map((s) => s.toUpperCase());
  if (Array.isArray(o.lines) && o.lines.length) input.licenseLines = o.lines as CreateLicenseeInput['licenseLines'];
  if (o.email) input.contactEmail = String(o.email);
  if (o.feeCap !== undefined) input.defaultFeeCapCents = positiveInt(String(o.feeCap), '--fee-cap');
  const drp = [o.drpFirstName, o.drpLastName, o.drpNpn];
  if (drp.some(Boolean)) {
    const drpMissing = [
      ...(!o.drpFirstName ? ['--drp-first-name'] : []),
      ...(!o.drpLastName ? ['--drp-last-name'] : []),
      ...(!o.drpNpn ? ['--drp-npn'] : []),
    ];
    if (drpMissing.length) failUsage(`The designated producer needs ${drpMissing.join(', ')} too.`, drpMissing);
    input.designatedProducer = { firstName: String(o.drpFirstName), lastName: String(o.drpLastName), npn: String(o.drpNpn) };
  }
  const usCitizen = yesNo(o.usCitizen, '--us-citizen');
  const financialInstitutionAffiliated = yesNo(o.financialInstitution, '--financial-institution');
  if (usCitizen !== undefined || financialInstitutionAffiliated !== undefined) {
    input.biographic = {
      ...(usCitizen !== undefined ? { usCitizen } : {}),
      ...(financialInstitutionAffiliated !== undefined ? { financialInstitutionAffiliated } : {}),
    };
  }
  const emailConsent = yesNo(o.emailConsent, '--email-consent');
  if (emailConsent !== undefined) input.communicationsConsent = emailConsent;
  return input;
}

function yesNoLabel(v: boolean | null | undefined): string | null {
  return typeof v === 'boolean' ? (v ? 'yes' : 'no') : null;
}

function yesNo(value: unknown, flag: string): boolean | undefined {
  const v = oneOf(value as string | undefined, ['yes', 'no'] as const, flag);
  return v === undefined ? undefined : v === 'yes';
}

function createLicenseeCommand(): Command {
  const licensee = new Command('licensee').description('Register and inspect licensees');

  licensee
    .command('add')
    .description('Register a licensee from flags, or many from a JSON file (never include SSNs, FEINs or passwords)')
    .option('-f, --file <path>', 'JSON file: one licensee object, an array, or { "licensees": [...], "onConflict": "update" }')
    .option('--type <type>', 'individual or business')
    .option('--npn <npn>', 'National Producer Number')
    .option('--first-name <name>', 'First name (individual)')
    .option('--last-name <name>', 'Last name (individual)')
    .option('--business-name <name>', 'Business name (business)')
    .option('--external-ref <ref>', 'Your own id for this licensee')
    .option('--resident-state <code>', 'Resident state, two-letter USPS code')
    .option('--renew-states <codes...>', 'States to renew, two-letter USPS codes')
    .option('--lines <lines...>', 'License lines, e.g. property casualty')
    .option('--email <email>', 'Licensee contact email')
    .option('--fee-cap <cents>', 'Default fee cap in cents')
    .option('--drp-first-name <name>', "Business: the designated responsible producer's first name")
    .option('--drp-last-name <name>', "Business: the designated responsible producer's last name")
    .option('--drp-npn <npn>', "Business: the designated responsible producer's NPN")
    .option('--us-citizen <yes|no>', 'Individual: is the licensee a U.S. citizen')
    .option('--financial-institution <yes|no>', 'Is the licensee affiliated with a financial institution')
    .option('--email-consent <yes|no>', 'Consent to email from the insurance department (asked when renewing WA)')
    .option('--mode <mode>', 'sandbox (default) or live')
    .option('--on-conflict <mode>', 'For a file: error (default) or update when the NPN exists')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const mode = oneOf(options.mode, MODES, '--mode');
      const onConflictFlag = oneOf(options.onConflict, ['error', 'update'] as const, '--on-conflict');

      if (options.file) {
        const { rows, bulk, onConflict } = readLicenseeFile(options.file);
        const withMode = mode ? rows.map((r) => (r && typeof r === 'object' && !r.mode ? { ...r, mode } : r)) : rows;
        const client = getClient();
        try {
          if (!bulk) {
            const row = await client.licensing.createLicensee(withMode[0]);
            if (isJsonMode()) return json(row);
            success(`Licensee ${row.id} registered (${row.mode})`);
            info(`Check what still blocks it: ${cliInvocation()} licensing licensee readiness ${row.id}`);
            return;
          }
          const out = await client.licensing.createLicensees(withMode, { onConflict: onConflictFlag ?? onConflict ?? 'error' });
          if (isJsonMode()) return json(out);
          success(`${out.created} created, ${out.updated} updated, ${out.failed} failed`);
          const failed = out.results.filter((r): r is Extract<typeof r, { errors: unknown }> => 'errors' in r);
          if (failed.length) {
            table(['Row', 'Field', 'Problem'], failed.flatMap((r) => r.errors.map((e) => [String(r.index), e.field, e.message])));
          }
        } catch (err) {
          failWith('Could not register licensees', err);
        }
        return;
      }

      const input = licenseeFromFlags(options);
      if (mode) input.mode = mode;
      const client = getClient();
      try {
        const row = await client.licensing.createLicensee(input);
        if (isJsonMode()) return json(row);
        success(`Licensee ${row.id} registered (${row.mode})`);
        info(`Check what still blocks it: ${cliInvocation()} licensing licensee readiness ${row.id}`);
      } catch (err) {
        failWith('Could not register the licensee', err);
      }
    });

  licensee
    .command('list')
    .alias('ls')
    .description('List licensees')
    .option('--mode <mode>', 'sandbox or live')
    .option('--external-ref <ref>', 'Only the licensee with this external ref')
    .option('-l, --limit <n>', 'Maximum results')
    .option('--cursor <cursor>', 'The nextCursor of the previous page')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const mode = oneOf(options.mode, MODES, '--mode');
      const limit = options.limit !== undefined ? positiveInt(options.limit, '--limit') : undefined;
      const client = getClient();
      try {
        const page = await client.licensing.listLicensees({ mode, externalRef: options.externalRef, limit, cursor: options.cursor });
        if (isJsonMode()) return json(page);
        if (page.data.length === 0) {
          info(`No licensees yet. Add one with "${cliInvocation()} licensing licensee add".`);
          return;
        }
        table(
          ['ID', 'Name', 'NPN', 'Mode', 'Ref', 'Created'],
          page.data.map((l) => [l.id, licenseeName(l), l.npn, l.mode, l.externalRef ?? '-', formatDate(l.createdAt)])
        );
        if (page.hasMore && page.nextCursor) info(`More: --cursor ${page.nextCursor}`);
      } catch (err) {
        failWith('Could not list licensees', err);
      }
    });

  licensee
    .command('show')
    .alias('get')
    .description('Show one licensee')
    .argument('<id>', 'Licensee id')
    .option('--json', 'Output as JSON')
    .action(async (id: string) => {
      const client = getClient();
      try {
        const l = await client.licensing.getLicensee(id);
        if (isJsonMode()) return json(l);
        keyValue({
          id: l.id,
          name: licenseeName(l),
          type: l.licenseeType,
          npn: l.npn,
          mode: l.mode,
          externalRef: l.externalRef,
          residentState: l.residentState,
          renewStates: l.renewStates,
          licenseLines: l.licenseLines,
          contactEmail: l.contactEmail,
          attestation: l.attestation ? (l.attestation.complete ? 'complete' : 'incomplete') : null,
          consent: l.consent ? l.consent.statementVersion : null,
          designatedProducer: l.designatedProducer
            ? `${l.designatedProducer.firstName} ${l.designatedProducer.lastName} (NPN ${l.designatedProducer.npn})`
            : null,
          usCitizen: yesNoLabel(l.biographic?.usCitizen),
          financialInstitution: yesNoLabel(l.biographic?.financialInstitutionAffiliated),
          emailConsent: yesNoLabel(l.communicationsConsent),
          defaultFeeCap: l.defaultFeeCapCents !== null ? cents(l.defaultFeeCapCents) : null,
          updated: formatDate(l.updatedAt),
        });
      } catch (err) {
        failWith('Could not read the licensee', err);
      }
    });

  licensee
    .command('identity-link')
    .description("Email a live licensee the link to enter their SSN last 4 and date of birth (never through this CLI)")
    .argument('<id>', 'Licensee id')
    .option('--json', 'Output as JSON')
    .action(async (id: string) => {
      const client = getClient();
      try {
        const sent = await client.licensing.sendIdentityLink(id);
        if (isJsonMode()) return json(sent);
        success(`Sent the identity link to ${sent.emailHint}; it expires ${formatDate(sent.expiresAt)}`);
      } catch (err) {
        failWith('Could not send the identity link', err);
      }
    });

  licensee
    .command('readiness')
    .description('What still blocks a licensee from a renewal')
    .argument('<id>', 'Licensee id')
    .option('--json', 'Output as JSON')
    .action(async (id: string) => {
      const client = getClient();
      try {
        const r = await client.licensing.readiness(id);
        if (isJsonMode()) return json(r);
        if (r.ready) {
          success(`Licensee ${r.licenseeId} is ready to renew (${r.mode})`);
          return;
        }
        warn(`Licensee ${r.licenseeId} is not ready (${r.mode})`);
        table(['Field', 'Code', 'What to do'], r.blockers.map((b) => [b.field, b.code, b.message]));
      } catch (err) {
        failWith('Could not check readiness', err);
      }
    });

  licensee
    .command('history')
    .description("A licensee's attestation, signature and consent versions, newest first")
    .argument('<id>', 'Licensee id')
    .option('-l, --limit <n>', 'Maximum results')
    .option('--cursor <cursor>', 'The nextCursor of the previous page')
    .option('--json', 'Output as JSON')
    .action(async (id: string, options) => {
      const limit = options.limit !== undefined ? positiveInt(options.limit, '--limit') : undefined;
      const client = getClient();
      try {
        const page = await client.licensing.listAttestationVersions(id, { limit, cursor: options.cursor });
        if (isJsonMode()) return json(page);
        if (page.data.length === 0) {
          info('No attestation, signature or consent recorded for this licensee yet.');
          return;
        }
        table(
          ['Version', 'Changed', 'Answer set SHA-256', 'Key', 'Recorded'],
          page.data.map((v) => [
            String(v.version),
            v.parts.join(' '),
            v.answerSetSha256 ? `${v.answerSetSha256.slice(0, 12)}...` : '-',
            v.apiKeyId ?? '-',
            formatDate(v.recordedAt),
          ])
        );
        if (page.hasMore && page.nextCursor) info(`More: --cursor ${page.nextCursor}`);
      } catch (err) {
        failWith('Could not read the attestation history', err);
      }
    });

  return licensee;
}

function createWebhookCommand(): Command {
  const webhook = new Command('webhook').description('Webhook endpoints for renewal events');

  webhook
    .command('add')
    .description('Register an https endpoint; prints its signing key once')
    .argument('<url>', 'Public https URL')
    .option('--event <types...>', `Event types (default all): ${EVENT_TYPES.join(', ')}`)
    .option('--json', 'Output as JSON')
    .action(async (url: string, options) => {
      const events = options.event as string[] | undefined;
      const unknown = (events ?? []).filter((e) => !(EVENT_TYPES as readonly string[]).includes(e));
      if (unknown.length) failUsage(`Unknown event type(s): ${unknown.join(', ')}. Allowed: ${EVENT_TYPES.join(', ')}`, ['--event']);
      const client = getClient();
      try {
        const ep = await client.licensing.createWebhook({ url, ...(events?.length ? { events: events as LicensingEventType[] } : {}) });
        if (isJsonMode()) return json(ep);
        success(`Webhook ${ep.id} registered for ${ep.url}`);
        warn('Store this signing key now. It is not shown again:');
        console.log(ep.signingKey);
        info('Verify each delivery with verifyWebhookSignature from @delegance/sdk.');
      } catch (err) {
        failWith('Could not register the webhook', err);
      }
    });

  webhook
    .command('list')
    .alias('ls')
    .description('List webhook endpoints')
    .option('--json', 'Output as JSON')
    .action(async () => {
      const client = getClient();
      try {
        const page = await client.licensing.listWebhooks();
        if (isJsonMode()) return json(page);
        if (page.data.length === 0) {
          info(`No webhooks. Add one with "${cliInvocation()} licensing webhook add <url>".`);
          return;
        }
        table(
          ['ID', 'URL', 'Active', 'Events', 'Failures'],
          page.data.map((w) => [w.id, w.url, w.isActive ? 'yes' : `no (${w.disabledReason ?? 'off'})`, w.events.join(' '), String(w.consecutiveFailures)])
        );
      } catch (err) {
        failWith('Could not list webhooks', err);
      }
    });

  webhook
    .command('rm')
    .alias('delete')
    .description('Delete a webhook endpoint')
    .argument('<id>', 'Webhook id')
    .option('--json', 'Output as JSON')
    .action(async (id: string) => {
      const client = getClient();
      try {
        const out = await client.licensing.deleteWebhook(id);
        if (isJsonMode()) return json(out);
        success(`Webhook ${id} deleted`);
      } catch (err) {
        failWith('Could not delete the webhook', err);
      }
    });

  return webhook;
}

const DOCTOR_MARK: Record<DoctorCheck['status'], string> = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', skip: 'SKIP' };

/**
 * `licensing doctor`: the self-check. It runs the whole sandbox flow with
 * your key and prints a checklist. Sandbox only; the test batch sends no
 * report email. Exit 0 when nothing failed, 1 otherwise.
 */
function createDoctorCommand(): Command {
  return new Command('doctor')
    .description('Self-check your integration: sandbox intake, readiness, error paths, a batch, the fee approval, webhooks, receipts. Sends no report email; never files live.')
    .option('--webhook-url <url>', 'Public https URL of your receiver; the doctor registers it for this run, rotates its key, and deletes it')
    .option('--listen <port>', 'Run a local verifying receiver on this port; point --webhook-url at a tunnel to it')
    .option('--timeout-sec <n>', 'Most seconds to wait for the sandbox renewals and deliveries (default 300)')
    .option('--keep', 'Keep the test licensees and webhook')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const url = options.webhookUrl as string | undefined;
      if (url !== undefined && !/^https:\/\/\S+$/.test(url)) failUsage('--webhook-url must be a public https URL.', ['--webhook-url']);
      if (options.listen !== undefined && !url) {
        failUsage('--listen needs --webhook-url: a public https URL that reaches this port, such as a tunnel.', ['--webhook-url']);
      }
      const port = options.listen !== undefined ? positiveInt(options.listen, '--listen') : undefined;
      const timeoutSec = options.timeoutSec !== undefined ? positiveInt(options.timeoutSec, '--timeout-sec') : 300;
      const client = getClient();
      let receiver: WebhookReceiver | null = null;
      try {
        if (port !== undefined) receiver = await startWebhookReceiver(port);
        const webhook = url ? (receiver ? receiver.asDoctorWebhook(url) : { url }) : undefined;
        if (!isJsonMode()) {
          info('Running the licensing doctor in sandbox. Nothing is filed, charged or emailed.');
          info('Its sandbox events (mode "sandbox") also go to every webhook endpoint you registered: make sure your handler ignores or tags them.');
        }
        const report = await client.licensing.doctor({
          ...(webhook ? { webhook } : {}),
          timeoutMs: timeoutSec * 1000,
          keep: options.keep === true,
          ...(isJsonMode() ? {} : { onCheck: (c: DoctorCheck) => console.log(`${DOCTOR_MARK[c.status]}  ${c.title}${c.detail ? `: ${c.detail}` : ''}`) }),
        });
        if (isJsonMode()) json(report);
        else {
          const count = (s: DoctorCheck['status']) => report.checks.filter((c) => c.status === s).length;
          const line = `${count('pass')} passed, ${count('fail')} failed, ${count('warn')} warnings, ${count('skip')} skipped (run ${report.runId})`;
          if (report.verdict === 'pass') success(line);
          else warn(line);
        }
        if (report.verdict === 'fail') process.exitCode = 1;
      } catch (err) {
        failWith('The doctor could not run', err);
      } finally {
        if (receiver) await receiver.close();
      }
    });
}

export function createLicensingCommand(): Command {
  const licensing = new Command('licensing').description('Licensing renewals for partners: licensees, renewals, receipts, webhooks');

  licensing.addCommand(createLicenseeCommand());
  licensing.addCommand(createDoctorCommand());

  licensing
    .command('pdb')
    .description("A producer's NIPR PDB licenses and report, for an NPN your account owns")
    .argument('<npn>', 'National Producer Number')
    .option('--fresh', 'Ask for a fresh report when the stored one is 30 days old or more')
    .option('--json', 'Output as JSON')
    .action(async (npn: string, options: { fresh?: boolean }) => {
      const client = getClient();
      try {
        const refresh = options.fresh ? await client.licensing.refreshPdb(npn) : null;
        let pdb: PdbLicenses;
        try {
          pdb = await client.licensing.getPdbLicenses(npn);
        } catch (err) {
          // A first pull: the request went in and nothing is stored yet.
          if (!(refresh?.refreshRequested && err instanceof NotFoundError)) throw err;
          pdb = { npn, source: 'nipr_pdb_report', asOf: null, report: null, refresh: null, licenses: [] };
        }
        if (isJsonMode()) return json({ ...pdb, ...(refresh ? { refreshRequest: refresh } : {}) });
        if (pdb.report) {
          (pdb.report.stale ? warn : success)(`PDB report for NPN ${pdb.npn} saved ${pdb.report.asOf}${pdb.report.stale ? ' (30 days old or more)' : ''}`);
          console.log(`PDF (link valid until ${formatDate(pdb.report.expiresAt)}): ${pdb.report.url}`);
        } else {
          warn(`No stored PDB report for NPN ${pdb.npn}`);
        }
        if (refresh) {
          if (refresh.refreshRequested) success(`Fresh report requested (${refresh.requestId}); run this again in about 30 minutes`);
          else success('The stored report is under 30 days old; nothing requested');
        }
        table(
          ['State', 'License', 'Type', 'Line of authority', 'Expires'],
          pdb.licenses.map((l) => [l.state, l.licenseNumber ?? '', l.licenseType ?? '', l.lineOfAuthority ?? '', l.expirationDate ?? '']),
        );
      } catch (err) {
        failWith('Could not read the PDB report', err);
      }
    });

  licensing
    .command('renew')
    .description('Queue renewals for licensees under a fee cap you authorize')
    .option('--licensee <ids...>', 'Licensee ids (up to 500)')
    .option('--fee-cap <cents>', 'Most you authorize per renewal, in cents')
    .option('--authorized-by-name <name>', 'Who authorizes the fees')
    .option('--authorized-by-email <email>', 'Their email')
    .option('--mode <mode>', 'sandbox (default) or live')
    .option('--scenario <scenario>', `Sandbox outcome: ${SCENARIOS.join(', ')}`)
    .option('--report-email <emails...>', 'Owner or admin emails for the batch report (default all)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const missing = [
        ...(!options.licensee?.length ? ['--licensee'] : []),
        ...(options.feeCap === undefined ? ['--fee-cap'] : []),
        ...(!options.authorizedByName ? ['--authorized-by-name'] : []),
        ...(!options.authorizedByEmail ? ['--authorized-by-email'] : []),
      ];
      if (missing.length) {
        failUsage(`Pass ${missing.join(', ')}.`, missing, `Check each licensee first: ${cliInvocation()} licensing licensee readiness <id>`);
      }
      const mode = oneOf(options.mode, MODES, '--mode') ?? 'sandbox';
      const scenario = oneOf(options.scenario, SCENARIOS, '--scenario');
      if (scenario && mode !== 'sandbox') failUsage('--scenario applies to sandbox renewals only.', ['--scenario']);
      const feeCapCents = positiveInt(options.feeCap, '--fee-cap');

      const input: QueueRenewalsInput = {
        mode,
        licenseeIds: options.licensee as string[],
        authorization: {
          authorizedByName: options.authorizedByName,
          authorizedByEmail: options.authorizedByEmail,
          feeCapCents,
          statementVersion: LICENSING_STATEMENT_VERSION,
        },
        ...(options.reportEmail?.length ? { reportEmails: options.reportEmail as string[] } : {}),
        ...(scenario ? { sandbox: { scenario } } : {}),
      };
      const client = getClient();
      try {
        const out = await client.licensing.queueRenewals(input);
        if (isJsonMode()) return json(out);
        success(`Batch ${out.batchId}: ${out.renewals.length} renewal(s) queued (${mode})`);
        table(['Renewal', 'Licensee', 'Status', 'States'], out.renewals.map((r) => [r.id, r.licenseeId, r.status, r.states.join(' ')]));
        info(`Follow one with "${cliInvocation()} licensing status <renewalId>".`);
      } catch (err) {
        failWith('Could not queue renewals', err);
      }
    });

  licensing
    .command('status')
    .description('Where a renewal stands')
    .argument('<renewalId>', 'Renewal id')
    .option('--json', 'Output as JSON')
    .action(async (renewalId: string) => {
      const client = getClient();
      try {
        const r = await client.licensing.getRenewal(renewalId);
        if (isJsonMode()) return json(r);
        keyValue({
          id: r.id,
          batch: r.batchId,
          licensee: r.licenseeId,
          mode: r.mode,
          status: r.status,
          step: r.step,
          states: r.states,
          fee: r.feeCents !== null ? cents(r.feeCents) : null,
          feeCap: r.feeCapCents !== null ? cents(r.feeCapCents) : null,
          order: r.orderNumber,
          updated: formatDate(r.updatedAt),
        });
        if (r.actionNeeded) warn(`${r.actionNeeded.message} Send ${r.actionNeeded.field}: ${r.actionNeeded.action}`);
        else if (r.note) info(r.note);
        if (r.status === 'completed') info(`Receipt: ${cliInvocation()} licensing receipt ${r.id} --out receipt.pdf`);
      } catch (err) {
        failWith('Could not read the renewal', err);
      }
    });

  licensing
    .command('approve-fee')
    .description('Raise the fee cap of a renewal paused at needs_input because the fee is above it')
    .argument('<renewalId>', 'Renewal id')
    .option('--fee-cap <cents>', 'The new most you authorize for this renewal, in cents')
    .option('--approved-by-name <name>', 'Who approved the new cap (required, never guessed)')
    .option('--approved-by-email <email>', 'Their email (required)')
    .option('--json', 'Output as JSON')
    .action(async (renewalId: string, options) => {
      // The approver flags are an explicit confirmation: this command never
      // prompts, so a run without them (TTY or not) stops before any request.
      const missing = [
        ...(options.feeCap === undefined ? ['--fee-cap'] : []),
        ...(!options.approvedByName ? ['--approved-by-name'] : []),
        ...(!options.approvedByEmail ? ['--approved-by-email'] : []),
      ];
      if (missing.length) {
        failUsage(`Pass ${missing.join(', ')}.`, missing, `Check the fee first: ${cliInvocation()} licensing status ${renewalId}`);
      }
      const feeCapCents = positiveInt(options.feeCap, '--fee-cap');
      // The server records the cap only; the approver is echoed here for the caller's records.
      const approval = {
        feeCapCents,
        approvedByName: String(options.approvedByName),
        approvedByEmail: String(options.approvedByEmail),
      };
      const client = getClient();
      try {
        const r = await client.licensing.approveFee(renewalId, feeCapCents);
        if (isJsonMode()) return json({ renewal: r, approval });
        success(`Renewal ${r.id}: fee cap raised to ${cents(feeCapCents)} (${r.status})`);
        info(`Approved by ${approval.approvedByName} <${approval.approvedByEmail}>`);
        info(`Follow it with "${cliInvocation()} licensing status ${r.id}".`);
      } catch (err) {
        failWith('Could not approve the fee', err);
      }
    });

  licensing
    .command('receipts')
    .description('List receipts of completed renewals')
    .option('--mode <mode>', 'sandbox or live')
    .option('-l, --limit <n>', 'Maximum results')
    .option('--cursor <cursor>', 'The nextCursor of the previous page')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const mode = oneOf(options.mode, MODES, '--mode');
      const limit = options.limit !== undefined ? positiveInt(options.limit, '--limit') : undefined;
      const client = getClient();
      try {
        const page = await client.licensing.listReceipts({ mode, limit, cursor: options.cursor });
        if (isJsonMode()) return json(page);
        if (page.data.length === 0) {
          info('No receipts yet. A renewal has one once it completes.');
          return;
        }
        table(
          ['Renewal', 'Order', 'Fee', 'States', 'Completed'],
          page.data.map((r) => [r.renewalId, r.orderNumber, cents(r.feeCents), r.states.join(' '), formatDate(r.completedAt ?? undefined)])
        );
        if (page.hasMore && page.nextCursor) info(`More: --cursor ${page.nextCursor}`);
      } catch (err) {
        failWith('Could not list receipts', err);
      }
    });

  licensing
    .command('receipt')
    .description('Download the receipt PDF of a completed renewal')
    .argument('<renewalId>', 'Renewal id')
    .option('-o, --out <file>', 'Where to write the PDF')
    .option('--json', 'Output as JSON')
    .action(async (renewalId: string, options) => {
      if (!options.out) failUsage('Pass --out <file.pdf>.', ['--out']);
      const client = getClient();
      try {
        const bytes = await client.licensing.getReceiptPdf(renewalId);
        writeFileSync(options.out, bytes);
        if (isJsonMode()) return json({ renewalId, path: options.out, bytes: bytes.byteLength });
        success(`Receipt saved to ${options.out} (${bytes.byteLength} bytes)`);
      } catch (err) {
        failWith('Could not download the receipt', err);
      }
    });

  licensing
    .command('audit')
    .description("Your account's audit trail: who did what, under which key, in order")
    .option('--after <seq>', 'The last seq you saw (0 for the start)')
    .option('-l, --limit <n>', 'Maximum results (1 to 500)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const after = options.after !== undefined ? nonNegativeInt(options.after, '--after') : undefined;
      const limit = options.limit !== undefined ? positiveInt(options.limit, '--limit') : undefined;
      const client = getClient();
      try {
        const page = await client.licensing.listAudit({ after, limit });
        if (isJsonMode()) return json(page);
        if (page.data.length === 0) {
          info('Nothing new in the audit trail.');
          return;
        }
        table(
          ['Seq', 'Type', 'Subject', 'Fields', 'Key', 'When'],
          page.data.map((e) => [
            String(e.seq),
            e.type,
            e.licenseeId ?? e.renewalId ?? e.webhookId ?? e.batchId ?? '-',
            e.fields.length ? e.fields.join(' ') : '-',
            e.apiKeyId ?? '-',
            formatDate(e.createdAt),
          ])
        );
        info(`Next: --after ${page.nextAfter}`);
      } catch (err) {
        failWith('Could not read the audit trail', err);
      }
    });

  licensing.addCommand(createWebhookCommand());

  return licensing;
}

/** A whole number >= 0, or a usage failure naming the flag. */
function nonNegativeInt(value: string, flag: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) failUsage(`${flag} must be a whole number of 0 or more, got "${value}"`, [flag]);
  return n;
}
