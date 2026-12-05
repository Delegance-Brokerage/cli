/**
 * Appetite commands for the Delegance CLI
 *
 * Which carriers will write a risk. With no API key, `match` answers from the
 * keyless tier (the live instant-carrier verdict, rate-limited per machine).
 * With a key it runs the partner match, which needs the `appetite:read`
 * scope; `read` and `write` do not include it. A key the server refuses, or
 * one the partner match will not serve, falls back to the keyless tier.
 */

import { Command } from 'commander';
import ora from 'ora';
import type { AppetiteMatchInput, AppetiteMatchResult } from '@delegance/sdk';
import { getClient, failWith, failUsage, positiveInt } from '../utils/client';
import { getApiKey } from '../utils/config';
import { runKeylessAppetite } from './keyless-quote';
import { EXIT, recordError } from '../utils/envelope';
import { error, info, warn, table, json } from '../utils/output';
import { cliInvocation } from '../utils/invocation';
import { isPartnerMatchUnavailable, isRejectedKeyError, notePartnerMatchUnavailable, noteRejectedKeyFallback } from '../utils/rejected-key';

function num(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Build the request body from CLI options. Exported for tests. */
export function buildMatchInput(options: Record<string, string | string[] | undefined>): AppetiteMatchInput {
  const list = (v: string | string[] | undefined): string[] | undefined => {
    if (v === undefined) return undefined;
    const parts = (Array.isArray(v) ? v : [v]).flatMap(p => p.split(',')).map(p => p.trim()).filter(Boolean);
    return parts.length ? parts : undefined;
  };
  return {
    state: String(options.state ?? '').toUpperCase(),
    industry: options.industry as string | undefined,
    businessDescription: options.description as string | undefined,
    naicsCode: options.naics as string | undefined,
    sicCode: options.sic as string | undefined,
    coverageTypes: list(options.coverage),
    carriers: list(options.carriers),
    marketSize: options.marketSize as AppetiteMatchInput['marketSize'],
    annualRevenue: num(options.revenue as string | undefined),
    annualPayroll: num(options.payroll as string | undefined),
    propertyValue: num(options.propertyValue as string | undefined),
    minFit: options.minFit as AppetiteMatchInput['minFit'],
    topK: num(options.top as string | undefined),
  };
}

/** The keyless appetite body from the match input. Exported for tests. */
export function keylessAppetiteBody(input: AppetiteMatchInput): Record<string, unknown> {
  return {
    coverages: input.coverageTypes?.length ? input.coverageTypes : ['general_liability'],
    state: input.state,
    ...(input.businessDescription || input.industry ? { description: input.businessDescription ?? input.industry } : {}),
    ...(input.naicsCode ? { naicsCode: input.naicsCode } : {}),
    ...(input.annualRevenue !== undefined ? { annualRevenue: input.annualRevenue } : {}),
  };
}

function printResult(result: AppetiteMatchResult): void {
  if (result.carrierResults.length === 0) {
    warn('No carrier appetite found for this risk');
  } else {
    console.log();
    table(
      ['Carrier', 'Status', 'Confidence', 'Best class', 'Products'],
      result.carrierResults.map(c => [
        c.carrier,
        c.overallStatus,
        `${Math.round(c.confidence * 100)}%`,
        c.bestMatch?.classDescription ?? '-',
        c.productsAvailable.join(', ')
      ])
    );
  }
  for (const w of result.warnings) warn(w);
}

export function createAppetiteCommand(): Command {
  const appetite = new Command('appetite').description('Check which carriers will write a risk');

  appetite
    .command('match')
    .description('Match a business to carrier appetite')
    .requiredOption('-s, --state <state>', 'Two-letter state code')
    .option('-i, --industry <industry>', 'Industry, e.g. "bakery"')
    .option('-d, --description <text>', 'What the business does')
    .option('--naics <code>', 'NAICS code')
    .option('--sic <code>', 'SIC code')
    .option('-c, --coverage <types>', 'Comma-separated coverage types, e.g. general_liability,workers_comp')
    .option('--carriers <names>', 'Comma-separated carriers to limit the match to')
    .option('--market-size <size>', '"Small Business" or "Middle Market"')
    .option('--revenue <usd>', 'Annual revenue')
    .option('--payroll <usd>', 'Annual payroll')
    .option('--property-value <usd>', 'Total property value')
    .option('--min-fit <fit>', 'Raise the quality floor: possible or strong')
    .option('--top <n>', 'Maximum matches (1-50)')
    .option('--no-wait', 'Return the job id instead of waiting for a cold match')
    .option('--timeout <ms>', 'How long to wait for a cold match', '120000')
    .option('--json', 'Output as JSON')
    .action(async (options) => {
      const input = buildMatchInput(options);
      const timeoutMs = positiveInt(options.timeout, '--timeout');
      if (!input.industry && !input.businessDescription && !input.naicsCode && !input.sicCode) {
        failUsage('Describe the business', ['--description'], 'Pass one of --industry, --description, --naics, or --sic');
      }

      // No key: the keyless tier answers with the live instant-carrier verdict.
      if (!getApiKey()) {
        await runKeylessAppetite(keylessAppetiteBody(input), { indicative: false });
        return;
      }

      const client = getClient();
      const spinner = ora('Matching appetite...').start();
      let start: Awaited<ReturnType<typeof client.appetite.match>>;
      try {
        start = await client.appetite.match(input);
      } catch (err) {
        // Only the start falls back: a refused key, or a key the partner match
        // will not serve, must not block a keyless-tier command. A queued job
        // that later 404s is that job's failure, reported below.
        if (isRejectedKeyError(err) || isPartnerMatchUnavailable(err)) {
          spinner.stop();
          if (isRejectedKeyError(err)) noteRejectedKeyFallback(err);
          else notePartnerMatchUnavailable(err);
          await runKeylessAppetite(keylessAppetiteBody(input), { indicative: false });
          return;
        }
        spinner.fail('Appetite match failed');
        failWith('API error', err);
      }
      try {
        if (start.status === 'succeeded') {
          spinner.succeed('Match ready (cached)');
          if (options.json) json(start);
          else printResult(start);
          return;
        }

        if (!options.wait) {
          spinner.succeed(`Match queued: ${start.jobId}`);
          if (options.json) json(start);
          else info(`Check it with "${cliInvocation()} appetite status ${start.jobId}"`);
          return;
        }

        spinner.text = `Matching appetite (about ${start.estimatedSeconds}s)...`;
        const done = await client.appetite.waitForMatch(start.jobId, { timeoutMs });
        spinner.succeed('Match ready');
        if (options.json) json(done);
        else printResult(done);
      } catch (err) {
        spinner.fail('Appetite match failed');
        failWith('API error', err);
      }
    });

  appetite
    .command('status <jobId>')
    .description('Check a queued appetite match')
    .option('--json', 'Output as JSON')
    .action(async (jobId: string, options) => {
      const client = getClient();
      const spinner = ora('Fetching match...').start();
      try {
        const job = await client.appetite.getMatch(jobId);
        if (job.status === 'succeeded') {
          spinner.succeed('Match ready');
          if (options.json) json(job);
          else printResult(job);
        } else if (job.status === 'failed') {
          spinner.fail(`Match failed: ${job.errorCode}${job.retryable ? ' (retryable)' : ''}`);
          recordError({ code: 'match_failed', message: `Match failed: ${job.errorCode}`, details: { job }, exitCode: EXIT.error });
          process.exit(EXIT.error);
        } else {
          spinner.info(`Match ${job.status}`);
          if (options.json) json(job);
        }
      } catch (err) {
        spinner.fail('Failed to fetch match');
        failWith('API error', err);
      }
    });

  return appetite;
}
