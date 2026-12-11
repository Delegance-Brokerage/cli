/**
 * `delegance capabilities` and `delegance check`: what Delegance can place.
 *
 *   capabilities   the public summary (GET /api/v1/capabilities, no key):
 *                  per coverage, the states where a quote is instant
 *                  online, instant up to a revenue limit, or placed by a broker.
 *   check          one answer for a NAICS class, state and coverage
 *                  (POST /api/v1/keyless/capabilities/check, no key):
 *                  instant, placeable or not_supported, with the next call.
 *
 * The CLI holds no catalog data: it makes the call and formats the answer.
 * `check` exits 0 for any answer and 3 when the catalog is off.
 */

import { Command } from 'commander';
import { getBaseUrl } from '../utils/config';
import { cliHeaders } from '../version';
import { keylessPost, KeylessApiError } from '../utils/keyless';
import { EXIT, isJsonMode, recordError } from '../utils/envelope';
import { failUsage, failWith } from '../utils/client';
import { error, info, json, table } from '../utils/output';

export const CATALOG_UNAVAILABLE = 'capability_catalog_unavailable';
const UNAVAILABLE_MESSAGE = 'The capability catalog is not available right now.';

interface Summary {
  version: string;
  generated_at: string;
  valid_through: string;
  coverages: { key: string; name: string; bands: Record<'small' | 'mid', { instant: string[]; instant_with_revenue_limit: string[]; placeable: string[] }> }[];
}

interface CheckAnswer {
  answer: 'instant' | 'placeable' | 'not_supported';
  meaning: string;
  scope: string;
  reason?: string;
  instant_possible_with?: string[];
  query: Record<string, unknown>;
  next: { action: string; steps: { purpose: string; cli: string }[] };
}

function unavailable(): never {
  recordError({ code: CATALOG_UNAVAILABLE, message: UNAVAILABLE_MESSAGE, exitCode: EXIT.auth });
  error(UNAVAILABLE_MESSAGE);
  process.exit(EXIT.auth);
}

/** GET the public summary. Throws KeylessApiError(404) when the catalog is off. */
export async function fetchCapabilities(): Promise<Summary> {
  const res = await fetch(`${getBaseUrl()}/api/v1/capabilities`, { headers: cliHeaders(), signal: AbortSignal.timeout(30_000) });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // handled below
  }
  if (!res.ok) throw new KeylessApiError(res.status, body);
  return body as unknown as Summary;
}

/** A whole dollar or head count from a flag ("2,000,000" or "$2000000"), or NaN when it is not one. */
function amount(v: string): number {
  const digits = String(v).replace(/[$,\s]/g, '');
  return /^\d+(\.\d+)?$/.test(digits) ? Number(digits) : Number.NaN;
}

/** The check request body from CLI options. Exported for tests and the parity harness. */
export function checkBody(o: Record<string, string | undefined>): Record<string, unknown> {
  return {
    ...(o.naics ? { naics: o.naics } : {}),
    state: o.state,
    coverage: o.coverage,
    ...(o.size ? { size: o.size } : {}),
    ...(o.employees !== undefined ? { employees: amount(o.employees) } : {}),
    ...(o.revenue !== undefined ? { revenue: amount(o.revenue) } : {}),
  };
}

export function createCapabilitiesCommand(): Command {
  return new Command('capabilities')
    .description('What Delegance can place, by coverage and state (no API key)')
    .option('--coverage <key>', 'Show one coverage, e.g. gl')
    .option('--json', 'Output as JSON')
    .action(async (options: { coverage?: string }) => {
      let summary: Summary;
      try {
        summary = await fetchCapabilities();
      } catch (err) {
        if (err instanceof KeylessApiError && err.status === 404) unavailable();
        failWith('Capabilities', err);
      }
      const want = options.coverage?.trim().toUpperCase();
      const shown = want ? { ...summary, coverages: summary.coverages.filter((c) => c.key === want) } : summary;
      if (isJsonMode()) {
        json(shown);
        return;
      }
      const rows = shown.coverages
        .map((c) => [c.name, c.bands.small.instant.length, c.bands.small.instant_with_revenue_limit.length, c.bands.small.placeable.length]);
      table(['Coverage', 'Instant states', 'Instant with revenue limit', 'Placeable states'], rows, { compact: true });
      info(`Catalog ${summary.version}, valid through ${summary.valid_through}. Check one class: delegance check --naics <code> --state <XX> --coverage <key>`);
    });
}

export function createCheckCommand(): Command {
  return new Command('check')
    .description('Can Delegance quote this instantly, place it, or not? (no API key)')
    .option('--naics <code>', 'Six-digit NAICS code')
    .option('-s, --state <state>', 'Two-letter state code')
    .option('-c, --coverage <key>', 'Coverage, e.g. gl, wc, bop, cyber, bond, flood')
    .option('--size <band>', 'small or mid')
    .option('--employees <n>', 'Employee count')
    .option('--revenue <usd>', 'Annual revenue in dollars')
    .option('--json', 'Output as JSON')
    .action(async (options: Record<string, string | undefined>) => {
      const missing = ['state', 'coverage'].filter((k) => !options[k]).map((k) => `--${k}`);
      if (missing.length) failUsage('A check needs a state and a coverage', missing, 'e.g. delegance check --naics 238220 --state NY --coverage gl');
      const body = checkBody(options);
      for (const flag of ['employees', 'revenue'] as const) {
        if (body[flag] !== undefined && !Number.isFinite(body[flag] as number)) {
          failUsage(`--${flag} must be a number, e.g. --${flag} ${flag === 'revenue' ? '2000000' : '12'}`);
        }
      }
      let answer: CheckAnswer;
      try {
        answer = await keylessPost<CheckAnswer>('capabilities/check', body, { timeoutMs: 30_000 });
      } catch (err) {
        if (err instanceof KeylessApiError && err.status === 404) unavailable();
        failWith('Capability check', err);
      }
      if (isJsonMode()) {
        json(answer);
        return;
      }
      info(`${answer.answer.replace('_', ' ')}: ${answer.meaning}`);
      if (answer.instant_possible_with?.length) info('Give --revenue to check the instant quote.');
      for (const step of answer.next.steps) info(`  ${step.purpose}: ${step.cli}`);
    });
}
