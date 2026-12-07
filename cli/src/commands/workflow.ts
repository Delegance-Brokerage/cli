/**
 * `delegance workflow list|show|run|status|reset`: common customer jobs as a
 * chain of CLI commands that prints the next command at every step and
 * resumes where it stopped (cli/src/workflows).
 */
import { Command } from 'commander';
import { findWorkflow, WORKFLOWS, type Workflow } from '../workflows/definitions';
import {
  advance,
  assertIsNext,
  assertSameRun,
  childRunner,
  loadState,
  newState,
  parseParams,
  resetWorkflow,
  saveState,
  failedStep,
  WorkflowError,
  lockedParams,
  producedNames,
  settleableNames,
  acquireRunLock,
  shellLine,
  type AccountKey,
  type ClaimedCompanyLookup,
  type RunReport,
  type StepRunner,
} from '../workflows/engine';
import { delegranceHome } from '../utils/install-id';
import { loadKeylessQuote } from '../utils/keyless-quotes';
import { canPrompt } from '../utils/prompt-guard';
import { loginWithBrowser } from './auth';
import { getApiKey, getBaseUrl, getConfigValue } from '../utils/config';
import { failUsage } from '../utils/client';
import { EXIT, isJsonMode, recordError } from '../utils/envelope';
import { error, info, json, line, success, warn } from '../utils/output';

/**
 * The account a run belongs to: never the key itself, only its public prefix.
 * The saved default company names the key a login stored beside it; a
 * DELEGANCE_API_KEY from the environment may belong to another company, so
 * its run is bound to the key prefix alone (a key belongs to one company).
 */
export function currentAccount(): AccountKey {
  const key = getApiKey();
  const prefix = key ? (key.match(/^(dlg_[A-Za-z0-9]{8})_/)?.[1] ?? 'key') : 'keyless';
  const fromEnv = Boolean(process.env.DELEGANCE_API_KEY);
  const companyId = key && !fromEnv ? ((getConfigValue('defaultCompanyId') as string | undefined) ?? null) : null;
  return { baseUrl: getBaseUrl(), companyId, keyPrefix: prefix };
}

function requireWorkflow(name: string): Workflow {
  const wf = findWorkflow(name);
  if (!wf) failUsage(`No workflow "${name}". Run "delegance workflow list".`, ['<name>']);
  return wf as Workflow;
}

function failWorkflow(err: unknown): never {
  if (err instanceof WorkflowError) {
    const exitCode = err.code === 'workflow_account_mismatch' || err.code === 'missing_input' || err.code.startsWith('unsafe') || err.code.startsWith('invalid') || err.code.startsWith('not_') || err.code.startsWith('unknown') || err.code.startsWith('wrong') || err.code === 'param_locked' || err.code === 'param_reserved' || err.code === 'workflow_busy' ? EXIT.usage : EXIT.error;
    recordError({ code: err.code, message: err.message, missing: err.missing, exitCode });
    error(err.message);
    process.exit(exitCode);
  }
  throw err;
}

/** The most of one step's result a human report prints inline (characters). */
const RESULT_LINE_MAX = 600;

/**
 * The human report's step lines. A finished step's result follows its line
 * (a gap list, an id, a signing or checkout link), so a person reads what a
 * step returned before the run asks them to review it or act on it. A long
 * result is cut, with the command that prints it whole. Exported for tests.
 */
export function formatReport(r: RunReport): string[] {
  const out = [`${r.title} (${r.workflow})`];
  for (const s of r.steps) {
    const mark = s.status === 'done' ? 'done' : s.status === 'skipped' ? 'skipped' : s.status === 'unavailable' ? 'not available here' : s.status === 'failed' ? 'FAILED' : s.status === 'in_flight' ? 'MAY HAVE RUN' : '...';
    out.push(`  ${s.id.padEnd(12)} ${mark.padEnd(18)} ${s.title}`);
    const full = `delegance workflow status ${r.workflow} --step ${s.id}`;
    if (s.data !== undefined) {
      // JSON escapes control characters, so a result cannot drive the terminal.
      const text = JSON.stringify(s.data);
      out.push(`      ${text.length <= RESULT_LINE_MAX ? text : `${text.slice(0, RESULT_LINE_MAX)}... (all of it: ${full})`}`);
    } else if (s.dataTruncated) {
      out.push(`      ${s.dataTruncated}`);
    }
  }
  return out;
}

function printReport(r: RunReport): void {
  if (isJsonMode()) {
    json(r);
    return;
  }
  for (const l of formatReport(r)) line(l);
  if (!r.next) {
    success('Workflow complete.');
    return;
  }
  const n = r.next;
  line('');
  info(`Next: ${n.title}`);
  if (n.instruction) line(`  ${n.instruction}`);
  if (n.needs?.length) warn(`Needs: ${n.needs.join(', ')}`);
  if (n.command) line(`  Command: ${n.commandLine ?? shellLine(n.command)}`);
  line(`  Continue: ${shellLine(n.continueWith)}`);
}

/** The company a signup on this machine carried a keyless quote into. */
export const claimedCompanyOnThisMachine: ClaimedCompanyLookup = (quoteId) => loadKeylessQuote(quoteId)?.claimedCompanyId ?? null;

interface RunDeps { home?: string; account?: AccountKey; runner?: StepRunner; claimedCompanyFor?: ClaimedCompanyLookup }

/** One `workflow run` call: load or start the run, advance it, save it. Exported for tests. */
export function runWorkflow(
  name: string,
  opts: { param?: string[]; confirm?: string; done?: string },
  deps: RunDeps = {},
): RunReport {
  const wf = findWorkflow(name);
  if (!wf) throw new WorkflowError('unknown_workflow', `No workflow "${name}". Run "delegance workflow list".`, ['<name>']);
  const home = deps.home ?? delegranceHome();
  const account = deps.account ?? currentAccount();
  const release = acquireRunLock(home, wf.name);
  try {
    return runLocked(wf, home, account, opts, deps);
  } finally {
    release();
  }
}

/**
 * `workflow run` for a person or a script: a step that needs a key offers the
 * browser login when someone can answer, then runs again once; a failed
 * required step ends the command nonzero. Exported for tests.
 */
export async function runWorkflowCommand(
  name: string,
  opts: { param?: string[]; confirm?: string; done?: string },
  deps: RunDeps & { canPrompt?: () => boolean; login?: () => Promise<void>; accountAfterLogin?: () => AccountKey; print?: (r: RunReport) => void } = {},
): Promise<{ report: RunReport; exitCode: number }> {
  const print = deps.print ?? printReport;
  let report = runWorkflow(name, opts, deps);
  if (report.next?.needsLogin && (deps.canPrompt ?? canPrompt)()) {
    await (deps.login ?? (() => loginWithBrowser(true, false)))();
    // The step never ran, so its confirm carries over; the account is the new key's.
    report = runWorkflow(name, { confirm: opts.confirm }, { ...deps, account: (deps.accountAfterLogin ?? currentAccount)() });
  }
  const failed = failedStep(report);
  if (failed) {
    recordError({
      code: 'workflow_step_failed',
      message: `Step "${failed.id}" of ${report.workflow} failed: ${failed.error?.message ?? failed.error?.code ?? 'see the step'}`,
      fix: shellLine(report.next?.continueWith ?? ['delegance', 'workflow', 'run', report.workflow]),
      details: { report: report as unknown as Record<string, unknown> },
      exitCode: EXIT.error,
    });
    if (!isJsonMode()) print(report);
    error(`Step "${failed.id}" failed.`);
    return { report, exitCode: EXIT.error };
  }
  if (report.next?.needsLogin) {
    recordError({ code: 'api_key_required', message: report.next.instruction ?? 'This step needs an API key.', fix: 'delegance login', details: { report: report as unknown as Record<string, unknown> }, exitCode: EXIT.auth });
    if (!isJsonMode()) print(report);
    return { report, exitCode: EXIT.auth };
  }
  print(report);
  return { report, exitCode: EXIT.ok };
}

function runLocked(wf: Workflow, home: string, account: AccountKey, opts: { param?: string[]; confirm?: string; done?: string }, deps: RunDeps): RunReport {
  const runner = deps.runner;
  const state = loadState(home, wf.name) ?? newState(wf, account);
  assertSameRun(state, wf, account, deps.claimedCompanyFor ?? claimedCompanyOnThisMachine);
  const incoming = parseParams(opts.param ?? []);
  // Settling an interrupted act may supply the values it returned; they are
  // its results, so they go to the run's values, never its parameters.
  const settleable = settleableNames(wf, state, opts.done);
  const settleValues: Record<string, string> = {};
  for (const k of Object.keys(incoming)) {
    if (!settleable.has(k)) continue;
    settleValues[k] = incoming[k];
    delete incoming[k];
  }
  const shadow = Object.keys(incoming).filter((k) => producedNames(wf).has(k));
  if (shadow.length) {
    throw new WorkflowError('param_reserved', `${shadow.join(', ')} comes from an earlier step's result and cannot be passed as a parameter.`, shadow.map((n) => `--param ${n}`));
  }
  const locked = lockedParams(wf, state);
  // Adding a value a finished step could have used is a change too.
  const changed = Object.keys(incoming).filter((k) => locked.has(k) && state.params[k] !== incoming[k]);
  if (changed.length) {
    throw new WorkflowError('param_locked', `Finished steps already used ${changed.join(', ')}; changing it would leave their results stale. Start over with "delegance workflow reset ${wf.name}".`, changed.map((n) => `--param ${n}`));
  }
  Object.assign(state.params, incoming);
  if (opts.confirm) assertIsNext(wf, state, opts.confirm, 'act');
  if (opts.done) assertIsNext(wf, state, opts.done, 'manual');
  const missingRequired = wf.params.filter((p) => p.required && !state.params[p.name]).map((p) => p.name);
  if (missingRequired.length) {
    saveState(home, state);
    throw new WorkflowError('missing_input', `"${wf.name}" needs ${missingRequired.map((n) => `--param ${n}=<value>`).join(' ')}`, missingRequired.map((n) => `--param ${n}`));
  }
  try {
    return advance(wf, state, { confirm: opts.confirm, done: opts.done, settleValues, runner: runner ?? childRunner(), persist: () => saveState(home, state) });
  } finally {
    saveState(home, state);
  }
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function createWorkflowCommand(): Command {
  const workflow = new Command('workflow').alias('workflows').description('Common jobs, step by step: get insured, a COI for a contract, a policy change, a renewal, a bond, a claim...');

  workflow
    .command('list')
    .description('Every workflow and what it ends with')
    .action(() => {
      const rows = WORKFLOWS.map((w) => ({ name: w.name, title: w.title, summary: w.summary, params: w.params.map((p) => ({ name: p.name, required: Boolean(p.required), description: p.description })), steps: w.steps.map((s) => ({ id: s.id, kind: s.kind, title: s.title })) }));
      if (isJsonMode()) {
        json({ workflows: rows });
        return;
      }
      for (const w of rows) line(`${w.name.padEnd(18)} ${w.summary}`);
      line('');
      info('Start one: delegance workflow run <name> --param name=value ...');
    });

  workflow
    .command('show <name>')
    .description('The steps and parameters of one workflow')
    .action((name: string) => {
      const wf = requireWorkflow(name);
      if (isJsonMode()) {
        json(wf);
        return;
      }
      line(`${wf.title}: ${wf.summary}`);
      for (const p of wf.params) line(`  --param ${p.name}=<value>${p.required ? ' (required)' : ''}  ${p.description}`);
      for (const s of wf.steps) line(`  ${s.id.padEnd(12)} ${s.kind.padEnd(7)} ${s.title}${s.argv ? `\n               delegance ${s.argv.join(' ')}` : ''}`);
    });

  workflow
    .command('run <name>')
    .description('Run reads, stop before anything that acts, print the next command; run again to resume')
    .option('-p, --param <name=value>', 'A workflow value; repeat for more', collect, [])
    .option('--confirm <step>', 'Run this step, which acts (files, binds, pays, signs, invites, requests)')
    .option('--done <step>', 'Mark this manual step done')
    .action(async (name: string, options) => {
      requireWorkflow(name);
      let exitCode: number;
      try {
        ({ exitCode } = await runWorkflowCommand(name, { param: options.param, confirm: options.confirm, done: options.done }));
      } catch (err) {
        failWorkflow(err);
      }
      if (exitCode !== EXIT.ok) process.exit(exitCode);
    });

  workflow
    .command('status <name>')
    .description('Where a workflow stopped, without running anything; --step <id> prints that step\'s saved result')
    .option('--step <id>', 'Print the full saved result of one finished step')
    .action((name: string, options: { step?: string }) => {
      const wf = requireWorkflow(name);
      let state: ReturnType<typeof loadState> = null;
      try {
        state = loadState(delegranceHome(), wf.name);
      } catch (err) {
        failWorkflow(err);
      }
      if (state && options.step) {
        try {
          assertSameRun({ ...state }, wf, currentAccount(), claimedCompanyOnThisMachine);
        } catch (err) {
          failWorkflow(err);
        }
        const rec = state.steps[options.step];
        if (!rec) failUsage(`No saved result for step "${options.step}" in ${wf.name}.`, ['--step']);
        if (isJsonMode()) json({ workflow: wf.name, step: options.step, status: rec.status, data: rec.data ?? null });
        else console.log(JSON.stringify(rec.data ?? null, null, 2));
        return;
      }
      if (!state) {
        if (isJsonMode()) json({ workflow: wf.name, started: false });
        else info(`"${wf.name}" has not started. Run: delegance workflow run ${wf.name}`);
        return;
      }
      try {
        assertSameRun(state, wf, currentAccount(), claimedCompanyOnThisMachine);
        // A dry advance on a copy: nothing runs and nothing is saved.
        printReport(advance(wf, JSON.parse(JSON.stringify(state)), { runner: () => ({ ok: false, exitCode: 1 }), dryRun: true }));
      } catch (err) {
        failWorkflow(err);
      }
    });

  workflow
    .command('reset <name>')
    .description('Forget where a workflow stopped')
    .action((name: string) => {
      const wf = requireWorkflow(name);
      let removed = false;
      try {
        removed = resetWorkflow(delegranceHome(), wf.name);
      } catch (err) {
        failWorkflow(err);
      }
      if (isJsonMode()) json({ workflow: wf.name, reset: removed });
      else success(removed ? `Reset "${wf.name}".` : `"${wf.name}" had no saved progress.`);
    });

  return workflow;
}
