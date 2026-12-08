/**
 * Quoting with NO API key (the keyless quote tier):
 *
 *   quote needs       what a quote needs and which documents answer it
 *   quote indicative  appetite plus an indicative premium range (never bindable)
 *   quote start / submit / status   real instant carrier quotes, keyless
 *
 * `quote start`, `submit` and `status` run this path when no API key is set
 * (or the quote id is a keyless quote this machine started). The quote token
 * stays in ~/.delegance/quotes/; `delegance signup` carries the newest one
 * into the new account. Delegance never reads the user's files: `quote needs`
 * tells the calling agent what to look for, and the agent passes structured
 * answers back with --agent-answers.
 */

import * as fs from 'fs';
import { Command } from 'commander';
import chalk from 'chalk';
import inquirer from 'inquirer';
import ora from 'ora';
import { failUsage, failWith } from '../utils/client';
import { info, json, table, warn, formatCurrency } from '../utils/output';
import { cliInvocation } from '../utils/invocation';
import { keylessPost, keylessUpload } from '../utils/keyless';
import { loadKeylessQuote, saveKeylessQuote, type KeylessQuoteRecord, type StoredBusiness } from '../utils/keyless-quotes';
import { canPrompt } from '../utils/prompt-guard';
import { EXIT, failCli, isJsonMode } from '../utils/envelope';
import { KEYLESS_UPLOAD_MAX_BYTES } from '../access-tiers';
import { getApiKey } from '../utils/config';
import { loadPendingSignup } from '../utils/pending-signup';
import { mlCoverageId, yesNoWord } from '../commerce/questions';
import { YES_NO_HINT, YES_NO_STATES, registerTogglePrompt } from '../utils/toggle-prompt';

// ---------------------------------------------------------------------------
// Shapes the keyless API returns (subset the CLI reads)
// ---------------------------------------------------------------------------

export interface KeylessQuestion {
  id: string;
  label: string;
  type: string;
  options?: { label: string; value: string }[];
  required: boolean;
  prefill?: string | number | boolean;
  prefillSource?: string;
}

export interface KeylessQuoteView {
  status: string;
  quoteId?: string;
  quoteToken?: string;
  questions?: KeylessQuestion[];
  missing?: string[];
  quotes?: Array<{ carrier: string; carrierName?: string; premium: string; status: string; bindable: false }>;
  handoffUrl?: string;
  handoffCoverages?: string[];
  instantCoverages?: string[];
  citations?: Array<{ field: string; value: unknown; source: { kind: string; name?: string } }>;
  bindable: false;
  identityStep?: { command: string; message: string };
}

interface AppetiteLine {
  coverage: string;
  verdict: string;
  carriers: string[];
  maybeCarriers: string[];
  premiumRange?: { low: number; median: number; high: number; sampleSize: number; tier?: string; basis?: string } | null;
  premiumRangeReason?: string;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export function splitList(v: unknown): string[] {
  return String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** The agent answers file: a JSON array of { field, value, source }. */
export function readAgentAnswers(file: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    failUsage(`Could not read ${file}: ${(e as Error).message}`, ['--agent-answers']);
  }
  if (!Array.isArray(parsed)) failUsage(`${file} must hold a JSON array of { field, value, source }.`, ['--agent-answers']);
  return parsed;
}

/** Profile flag -> the agent-answer fields that can stand in for it. */
const PROFILE_FLAGS: Array<[string, string, string[]]> = [
  ['business', '--business', ['business_name', 'company_name', 'legal_name', 'name']],
  ['description', '--description', ['business_description', 'description', 'industry']],
  ['employees', '--employees', ['employee_count', 'employees']],
  ['street', '--street', ['street_address', 'street', 'address']],
  ['city', '--city', ['city']],
  ['state', '--state', ['state']],
  ['zip', '--zip', ['zip_code', 'zip', 'postal_code']],
];

/** The flags a keyless quote start still lacks, after the agent answers. */
export function keylessStartMissing(options: Record<string, unknown>, agentAnswers: unknown[]): string[] {
  const fields = new Set(agentAnswers.map((a) => String((a as { field?: unknown })?.field ?? '').toLowerCase()));
  return PROFILE_FLAGS
    .filter(([key, , aliases]) => !String(options[key] ?? '').trim() && !aliases.some((f) => fields.has(f)))
    .map(([, flag]) => flag);
}

/**
 * The options with every empty profile flag filled from the agent answers
 * that stood in for it, so the local quote record holds the whole business
 * and `delegance signup` can prefill it. A flag the person passed wins.
 */
export function withAgentProfile(options: Record<string, unknown>, agentAnswers: unknown[]): Record<string, unknown> {
  const byField = new Map<string, unknown>();
  for (const a of agentAnswers) {
    const { field, value } = (a ?? {}) as { field?: unknown; value?: unknown };
    const key = String(field ?? '').toLowerCase();
    if (key && !byField.has(key) && (typeof value === 'string' || typeof value === 'number') && String(value).trim()) byField.set(key, String(value).trim());
  }
  const out = { ...options };
  for (const [key, , aliases] of PROFILE_FLAGS) {
    if (String(out[key] ?? '').trim()) continue;
    const hit = aliases.find((f) => byField.has(f));
    if (hit) out[key] = byField.get(hit);
  }
  return out;
}

export function businessFromOptions(o: Record<string, unknown>): Record<string, unknown> {
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const n = (v: unknown) => (v === undefined ? undefined : Number(String(v).replace(/[$,\s]/g, '')));
  const address = { street: s(o.street), city: s(o.city), state: s(o.state)?.toUpperCase(), zip: s(o.zip) };
  return Object.fromEntries(Object.entries({
    name: s(o.business),
    description: s(o.description),
    employees: s(o.employees),
    revenue: n(o.revenue),
    payroll: n(o.payroll),
    phone: s(o.phone),
    email: s(o.email),
    website: s(o.website),
    address: Object.values(address).some(Boolean) ? address : undefined,
  }).filter(([, v]) => v !== undefined && !(typeof v === 'number' && !Number.isFinite(v))));
}

export function storedBusiness(b: Record<string, any>): StoredBusiness {
  return {
    name: b.name, description: b.description, employees: b.employees,
    street: b.address?.street, city: b.address?.city, state: b.address?.state, zip: b.address?.zip,
    website: b.website, phone: b.phone, email: b.email,
  };
}

/**
 * The local keyless quote for an id, when this machine should use the keyless
 * path for it. A quote a signup carried stays keyless until that signup's key
 * is collected: the server keeps serving it keyless until the email is
 * confirmed, and the pending signup that carried it (or no key at all) means
 * this machine has no key for the new account yet. A later signup that
 * carried a different quote does not pull this one back to the keyless path.
 */
export function keylessRecordFor(quoteId: string): KeylessQuoteRecord | null {
  const rec = loadKeylessQuote(quoteId);
  if (!rec) return null;
  return !rec.claimedAt || !getApiKey() || carriedByPendingSignup(rec) ? rec : null;
}

function carriedByPendingSignup(rec: KeylessQuoteRecord): boolean {
  const pending = loadPendingSignup();
  if (!pending) return false;
  if (pending.carriedQuoteId) return pending.carriedQuoteId === rec.quoteId;
  // A signup saved before carriedQuoteId existed: signup saves the pending
  // file just before it marks the quote claimed, so the carrying signup is
  // never newer than claimedAt, and a later signup always is.
  return Boolean(pending.createdAt && rec.claimedAt && pending.createdAt <= rec.claimedAt);
}

/** Keyless when no key is set, or the id is a keyless quote of this machine that keylessRecordFor still serves. */
export function useKeylessFor(quoteId?: string): boolean {
  if (!getApiKey()) return true;
  return quoteId ? keylessRecordFor(quoteId) !== null : false;
}

const TERMINAL = new Set(['quoted', 'handoff', 'needs_application', 'expired']);

// ---------------------------------------------------------------------------
// Printing
// ---------------------------------------------------------------------------

function printAppetite(lines: AppetiteLine[], withRange: boolean): void {
  table(
    withRange ? ['Coverage', 'Appetite', 'Carriers', 'Indicative range'] : ['Coverage', 'Appetite', 'Carriers'],
    lines.map((l) => {
      const carriers = [...l.carriers, ...l.maybeCarriers.map((c) => `${c} (maybe)`)].join(', ') || '-';
      const range = l.premiumRange
        ? `${formatCurrency(l.premiumRange.low)} to ${formatCurrency(l.premiumRange.high)} (n=${l.premiumRange.sampleSize})`
        : (l.premiumRangeReason ?? '-').replace(/_/g, ' ');
      return withRange ? [l.coverage, l.verdict, carriers, range] : [l.coverage, l.verdict, carriers];
    }),
    { compact: true },
  );
}

export function printKeylessQuote(view: KeylessQuoteView): void {
  if (view.status === 'quoted' && view.quotes?.length) {
    table(
      ['Carrier', 'Premium', 'Status'],
      view.quotes.map((q) => [q.carrierName ?? q.carrier, q.premium ? formatCurrency(Number(q.premium)) : '-', q.status]),
      { compact: true },
    );
  } else {
    info(`Status: ${view.status.replace(/_/g, ' ')}`);
  }
  if (view.handoffUrl) info(`Coverages a broker places by hand: ${(view.handoffCoverages ?? []).join(', ') || 'see link'}. ${view.handoffUrl}`);
  if (view.citations?.length) info(`${view.citations.length} answer(s) came from your agent, cited on the quote.`);
  warn(`Not bindable yet. To bind, run "${cliInvocation()} signup": it confirms your email and carries this quote into your account.`);
}

// ---------------------------------------------------------------------------
// Keyless flows
// ---------------------------------------------------------------------------

/** The listed option a yes/no answer sends, matched on its value or its label; undefined when none matches. */
function yesNoOption(q: KeylessQuestion, word: 'yes' | 'no'): { label: string; value: string } | undefined {
  return q.options?.find((o) => yesNoWord(o.value) === word || yesNoWord(o.label) === word);
}

/**
 * A yes/no the toggle screen can carry: its prefill (if any) reads as yes or
 * no, and its options (if any) are exactly one yes and one no. Any other
 * yes/no (a third choice such as N/A, an unclear prefill) keeps the
 * one-at-a-time prompt, so its own option values and prefill survive.
 */
function fitsYesNoScreen(q: KeylessQuestion): boolean {
  if (q.type !== 'yes_no') return false;
  if (q.prefill !== undefined && q.prefill !== '' && !yesNoWord(q.prefill)) return false;
  if (!q.options?.length) return true;
  return q.options.length === 2 && !!yesNoOption(q, 'yes') && !!yesNoOption(q, 'no');
}

/**
 * Every yes/no question on one Yes/No screen (each row starts at its prefill,
 * else No, and space flips it), then the rest one at a time. Exported for tests.
 */
export async function askKeylessQuestions(questions: KeylessQuestion[]): Promise<Record<string, unknown>> {
  const answers: Record<string, unknown> = {};
  const yesNo = questions.filter(fitsYesNoScreen);
  if (yesNo.length) {
    registerTogglePrompt();
    const { yes } = await inquirer.prompt([{
      type: 'toggle',
      name: 'yes',
      message: 'Your answers.',
      hint: YES_NO_HINT,
      states: YES_NO_STATES,
      pageSize: 20,
      choices: yesNo.map((q) => ({ name: q.label, value: q.id, checked: yesNoWord(q.prefill) === 'yes' })),
    } as never]);
    const picked = new Set<string>(yes as string[]);
    for (const q of yesNo) {
      const word = picked.has(q.id) ? 'yes' : 'no';
      // Send the option's own value when the question lists one ("Yes"), as the list prompt did.
      answers[q.id] = yesNoOption(q, word)?.value ?? word;
    }
  }
  for (const q of questions.filter((x) => !fitsYesNoScreen(x))) {
    const label = `${q.label}${q.required ? '' : chalk.dim(' (optional)')}`;
    // eslint-disable-next-line no-await-in-loop -- one question at a time
    const a = await inquirer.prompt([
      q.options?.length
        ? { type: 'select', name: 'v', message: label, choices: q.options.map((o) => ({ name: o.label, value: o.value })), default: q.prefill }
        : { type: 'input', name: 'v', message: label, default: q.prefill, validate: (v: string) => !q.required || !!String(v).trim() || 'Required' },
    ]);
    if (a.v !== undefined && a.v !== '') answers[q.id] = a.v;
  }
  return answers;
}

async function pollKeyless(rec: KeylessQuoteRecord, timeoutMs: number): Promise<KeylessQuoteView> {
  const started = Date.now();
  const spinner = isJsonMode() ? null : ora('Waiting for carriers to price...').start();
  try {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- polling
      const view = await keylessPost<KeylessQuoteView>('quotes/status', { quoteToken: rec.quoteToken, quoteId: rec.quoteId });
      if (TERMINAL.has(view.status) || Date.now() - started > timeoutMs) {
        spinner?.stop();
        return view;
      }
      if (spinner) spinner.text = `Waiting for carriers (${Math.round((Date.now() - started) / 1000)}s): ${view.status}`;
      // eslint-disable-next-line no-await-in-loop -- polling
      await new Promise((r) => setTimeout(r, 10_000));
    }
  } catch (err) {
    spinner?.fail('Could not read the quote');
    failWith('Keyless quote', err);
  }
}

async function submitAndMaybeWait(rec: KeylessQuoteRecord, answers: Record<string, unknown>, options: { wait?: boolean; timeout?: string }): Promise<void> {
  const spinner = isJsonMode() ? null : ora('Sending your answers to the carriers...').start();
  let view: KeylessQuoteView;
  try {
    view = await keylessPost<KeylessQuoteView>('quotes/submit', { quoteToken: rec.quoteToken, quoteId: rec.quoteId, answers });
    spinner?.succeed(`Filed: ${view.status.replace(/_/g, ' ')}`);
  } catch (err) {
    spinner?.fail('Nothing confirmed as sent');
    console.error(`Before trying again, check whether it went through: ${cliInvocation()} quote status ${rec.quoteId}`);
    failWith('Submit failed', err);
  }
  if (view.status === 'collecting' && view.missing?.length) {
    failUsage(`Some required answers are missing: ${view.missing.join(', ')}`, [], `Add them to the answers file and run "${cliInvocation()} quote submit ${rec.quoteId} --answers <file>".`);
  }
  if (options.wait === false || TERMINAL.has(view.status)) {
    if (isJsonMode()) json({ quoteId: rec.quoteId, ...view });
    else printKeylessQuote(view);
    return;
  }
  const final = await pollKeyless(rec, (Number(options.timeout) || 10) * 60_000);
  if (isJsonMode()) json({ quoteId: rec.quoteId, ...final });
  else printKeylessQuote(final);
}

function readAnswersFile(file: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch (e) {
    failUsage(`Could not read ${file}: ${(e as Error).message}`, ['--answers']);
  }
  failUsage(`${file} must hold a JSON object of question id -> answer.`, ['--answers']);
}

export async function runKeylessStart(options: Record<string, any>): Promise<void> {
  // ML aliases (ml, dno, epl, fiduciary) become their coverage ids; the rest go as typed.
  const coverages = [...new Set(splitList(options.coverage).map(mlCoverageId))];
  if (coverages.length === 0) failUsage('Name at least one coverage with --coverage', ['--coverage']);
  const agentAnswers = options.agentAnswers ? readAgentAnswers(String(options.agentAnswers)) : [];

  let missing = keylessStartMissing(options, agentAnswers);
  if (missing.length && canPrompt()) {
    info('No API key needed to quote. A few details about the business:');
    const prompts = missing.map((flag) => ({ type: 'input', name: flag.slice(2), message: `${flag.slice(2)}:`, flag }));
    const got = await inquirer.prompt(prompts as never);
    Object.assign(options, got);
    missing = keylessStartMissing(options, agentAnswers);
  }
  if (missing.length) {
    failUsage(`A keyless quote needs ${missing.join(', ')}.`, missing, `See what to gather: ${cliInvocation()} quote needs --coverage ${coverages.join(',')} --json`);
  }

  const business = businessFromOptions(options);
  const spinner = isJsonMode() ? null : ora('Checking which carriers can quote (no API key needed)...').start();
  let view: KeylessQuoteView;
  try {
    view = await keylessPost<KeylessQuoteView>('quotes', { coverages, business, agentAnswers }, { timeoutMs: 120_000 });
  } catch (err) {
    spinner?.fail('Could not start the quote');
    failWith('Keyless quote', err);
  }
  spinner?.succeed(`Quote started: ${view.status.replace(/_/g, ' ')}`);

  const { quoteToken, ...publicView } = view;
  if (!view.quoteId || !quoteToken) {
    // handoff / needs_profile: nothing to submit keyless.
    if (isJsonMode()) json(publicView);
    else printKeylessQuote(view);
    return;
  }
  const rec: KeylessQuoteRecord = {
    quoteId: view.quoteId,
    quoteToken,
    coverages,
    // The server reads the agent answers itself; the local copy needs them
    // folded in, or signup would ask again for what the agent supplied.
    business: storedBusiness(businessFromOptions(withAgentProfile(options, agentAnswers))),
    createdAt: new Date().toISOString(),
  };
  saveKeylessQuote(rec);

  let answers: Record<string, unknown> | null = null;
  if (options.answers) answers = readAnswersFile(String(options.answers));
  else if (!isJsonMode() && canPrompt() && view.questions?.length) answers = await askKeylessQuestions(view.questions);

  if (!answers) {
    // Machine mode: the questions, and the command that files the answers.
    if (isJsonMode()) {
      json({ ...publicView, next: { command: `${cliInvocation()} quote submit ${rec.quoteId} --answers <file.json> --json` } });
      return;
    }
    info(`Answer the carriers' questions with: ${cliInvocation()} quote submit ${rec.quoteId} --answers <file.json>`);
    return;
  }
  await submitAndMaybeWait(rec, answers, options);
}

export async function runKeylessSubmit(quoteId: string, options: Record<string, any>): Promise<void> {
  const rec = keylessRecordFor(quoteId);
  if (!rec) failUsage(`No keyless quote ${quoteId} on this machine. Start one with "${cliInvocation()} quote start".`);
  if (!options.answers) failUsage('Pass the answers file with --answers', ['--answers']);
  await submitAndMaybeWait(rec, readAnswersFile(String(options.answers)), options);
}

export async function runKeylessStatus(quoteId: string, options: Record<string, any>): Promise<void> {
  const rec = keylessRecordFor(quoteId);
  if (!rec) failUsage(`No keyless quote ${quoteId} on this machine. With an API key, check it with "${cliInvocation()} quote status ${quoteId}".`);
  if (options.wait) {
    const view = await pollKeyless(rec, (Number(options.timeout) || 10) * 60_000);
    if (isJsonMode()) json({ quoteId, ...view });
    else printKeylessQuote(view);
    return;
  }
  try {
    const view = await keylessPost<KeylessQuoteView>('quotes/status', { quoteToken: rec.quoteToken, quoteId });
    if (isJsonMode()) json({ quoteId, ...view });
    else printKeylessQuote(view);
  } catch (err) {
    failWith('Keyless quote', err);
  }
}

/**
 * Upload documents to a keyless quote: the files the agent found with its
 * user's permission. The server caps it at 5 a quote and 10 MB a file.
 */
export async function runKeylessUpload(files: string[], quoteId: string, documentType?: string): Promise<void> {
  const rec = keylessRecordFor(quoteId);
  if (!rec) failUsage(`No keyless quote ${quoteId} on this machine. Start one with "${cliInvocation()} quote start".`, ['--quote']);
  const results: Array<Record<string, unknown>> = [];
  for (const file of files) {
    const stat = fs.existsSync(file) ? fs.statSync(file) : null;
    if (!stat || stat.isDirectory()) {
      results.push({ file, status: 'error', error: 'not a file' });
      continue;
    }
    // Checked before the file is read: a large file never reaches memory.
    if (stat.size > KEYLESS_UPLOAD_MAX_BYTES) {
      results.push({ file, status: 'error', error: `over the ${KEYLESS_UPLOAD_MAX_BYTES / (1024 * 1024)} MB keyless limit` });
      continue;
    }
    const spinner = isJsonMode() ? null : ora(`Uploading ${file}...`).start();
    try {
      // eslint-disable-next-line no-await-in-loop -- the per-quote cap counts each file in order
      const r = await keylessUpload(file, rec.quoteToken, rec.quoteId, documentType);
      spinner?.succeed(`Uploaded ${r.fileName} (at most ${r.limitPerQuote} on a quote)`);
      results.push({ file, status: 'uploaded', documentId: r.documentId, documentType: r.documentType, provenance: 'agent-supplied' });
    } catch (err) {
      spinner?.fail(`Failed to upload ${file}`);
      if (results.length === 0 && files.length === 1) failWith('Upload failed', err);
      results.push({ file, status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }
  const failed = results.filter((r) => r.status === 'error');
  if (failed.length) {
    // Any failure is a failed command: an error envelope carrying every file's result.
    failCli({
      code: failed.length === results.length ? 'upload_failed' : 'upload_partial',
      message: `${failed.length} of ${results.length} file(s) did not upload.`,
      details: { quoteId, results },
      exitCode: EXIT.error,
    });
  }
  if (isJsonMode()) json({ quoteId, results });
}

/** Keyless appetite (used by `appetite match` without a key). */
export async function runKeylessAppetite(body: Record<string, unknown>, opts: { indicative: boolean }): Promise<void> {
  const spinner = isJsonMode() ? null : ora(opts.indicative ? 'Pricing an indicative range...' : 'Checking appetite...').start();
  try {
    const data = await keylessPost<{
      lines: AppetiteLine[];
      naics: { code: string | null; source: string; suggestions?: { code: string; title: string }[] };
      disclaimer?: string;
      next?: { command: string; note: string };
    }>(
      opts.indicative ? 'indicative' : 'appetite',
      body,
    );
    spinner?.stop();
    if (isJsonMode()) {
      json(data);
      return;
    }
    if (!data.naics.code) {
      const close = (data.naics.suggestions ?? []).map((s) => `${s.code} ${s.title}`).join('; ');
      warn(close
        ? `Could not pick one business class from the description. Closest: ${close}. Pass the right one with --naics.`
        : 'Could not tell the business class from the description; pass --naics for a sharper answer.');
    }
    if (data.naics.code && data.naics.source === 'assumed') {
      const others = (data.naics.suggestions ?? []).filter((s) => s.code !== data.naics.code).map((s) => `${s.code} ${s.title}`).join('; ');
      warn(`Assumed business class ${data.naics.code} from the description.${others ? ` Other close classes: ${others}.` : ''} Pass --naics to set it.`);
    }
    printAppetite(data.lines, opts.indicative);
    const bases = [...new Set(data.lines.map((l) => l.premiumRange?.basis).filter(Boolean))];
    bases.forEach((b) => info(`Range basis: ${b}.`));
    if (opts.indicative && data.lines.length > 0 && data.lines.every((l) => !l.premiumRange)) {
      info('No indicative range yet: too few comparable quotes are on record. A real quote is free and prices this business itself.');
    }
    if (data.disclaimer) info(data.disclaimer);
    if (data.next) {
      info(data.next.note);
      info(`Next: ${data.next.command}`);
    } else {
      info(`Real carrier prices: ${cliInvocation()} quote start --coverage ${String((body.coverages as string[]).join(','))} (no API key needed)`);
    }
  } catch (err) {
    spinner?.fail(opts.indicative ? 'Indicative quote failed' : 'Appetite check failed');
    failWith('Keyless quote', err);
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function riskBody(options: Record<string, any>): Record<string, unknown> {
  // ML aliases (ml, dno, epl, fiduciary) become their coverage ids; the rest go as typed.
  const coverages = [...new Set(splitList(options.coverage).map(mlCoverageId))];
  if (coverages.length === 0) failUsage('Name at least one coverage with --coverage', ['--coverage']);
  if (!/^[A-Za-z]{2}$/.test(String(options.state ?? ''))) failUsage('Pass the two-letter state with --state, e.g. TX', ['--state']);
  if (!options.description && !options.naics) failUsage('Describe the business with --description (or pass --naics)', ['--description']);
  return {
    coverages,
    state: String(options.state).toUpperCase(),
    ...(options.description ? { description: String(options.description) } : {}),
    ...(options.naics ? { naicsCode: String(options.naics) } : {}),
    ...(options.revenue ? { annualRevenue: Number(options.revenue) } : {}),
  };
}

export function addKeylessQuoteCommands(quote: Command): void {
  quote
    .command('needs')
    .description('What a quote needs and which documents answer it (for your agent to gather). No API key.')
    .option('-c, --coverage <list>', 'Coverages, comma-separated: gl, wc, bop, property, cyber, pl, auto, umbrella', 'gl')
    .option('--held <fields>', 'Fields you already have, comma-separated (left out of the list)')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      try {
        const data = await keylessPost<Record<string, any>>('quotes/needs', { coverages: splitList(options.coverage), held: splitList(options.held) });
        if (isJsonMode()) {
          json(data);
          return;
        }
        info('Fields a carrier needs (pass as flags, or let your agent find them):');
        table(['Field', 'Flag', 'Usually in'], (data.fields as any[]).map((f) => [f.label, f.flag ?? '-', (f.foundIn as string[]).join(', ') || 'ask the owner']), { compact: true });
        info('Documents that answer them:');
        for (const d of data.documents as any[]) console.log(`  - ${d.title}: ${d.likelyFileNames.slice(0, 4).join(', ')}`);
        warn('Ask the business owner before reading any private file. Never send tax ids or SSNs.');
        info(`Next: ${data.next.command}`);
      } catch (err) {
        failWith('Could not load what the quote needs', err);
      }
    });

  quote
    .command('indicative')
    .description('Appetite plus an indicative premium range. Not an offer, never bindable. No API key.')
    .option('-c, --coverage <list>', 'Coverages, comma-separated', 'gl')
    .option('-s, --state <state>', 'Two-letter state code')
    .option('-d, --description <text>', 'What the business does')
    .option('--naics <code>', 'NAICS code, when known')
    .option('--revenue <usd>', 'Annual revenue')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      await runKeylessAppetite(riskBody(options), { indicative: true });
    });
}

/** Options `quote start` gains for the keyless path. */
export function addKeylessStartOptions(cmd: Command): Command {
  return cmd
    .option('--business <name>', 'Keyless: legal business name')
    .option('--description <text>', 'Keyless: what the business does, one sentence')
    .option('--employees <band>', 'Keyless: employees (0, 1, 2-10, 11-25, 26-50, 51-100, 100-499, 500+)')
    .option('--street <street>', 'Keyless: business street address')
    .option('--city <city>', 'Keyless: city')
    .option('--state <state>', 'Keyless: two-letter state')
    .option('--zip <zip>', 'Keyless: ZIP code')
    .option('--revenue <usd>', 'Keyless: annual revenue')
    .option('--payroll <usd>', 'Keyless: annual payroll')
    .option('--phone <phone>', 'Keyless: business phone (optional)')
    .option('--email <email>', 'Keyless: contact email (optional; some carriers file only with one)')
    .option('--website <url>', 'Keyless: website (optional)')
    .option('--agent-answers <file>', 'JSON array of { field, value, source } your agent found (cited as agent-supplied)');
}
