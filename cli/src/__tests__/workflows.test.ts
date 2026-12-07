/**
 * Workflows (cli/src/workflows): every step names a real command and real
 * flags, values cannot become flags, reads run and acts wait for --confirm,
 * progress resumes, and a run refuses to resume under another account.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Command } from 'commander';

vi.mock('conf', () => {
  class MockConf {
    get() { return undefined; }

    set() {}

    delete() {}

    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});

import { WORKFLOWS, findWorkflow } from '../workflows/definitions';
import { resolveArgv, parseParams, advance, newState, loadState, WorkflowError, shellLine, acquireRunLock, failedStep, resetWorkflow, lockHooks, defaultLockHooks, type StepRunner } from '../workflows/engine';
import { runWorkflow, runWorkflowCommand, formatReport } from '../commands/workflow';
import { createProgram } from '../program';

const ACCOUNT = { baseUrl: 'https://portal.example', companyId: 'c1', keyPrefix: 'dlg_abcdefgh' };
let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-wf-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

function find(program: Command, words: string[]): Command | undefined {
  let cur: Command | undefined = program;
  for (const w of words) {
    cur = cur?.commands.find((c) => c.name() === w || c.aliases().includes(w));
    if (!cur) return undefined;
  }
  return cur;
}

describe('workflow definitions', () => {
  it('coi-for-contract stops for a review of the requirement check before it issues a certificate', () => {
    const wf = findWorkflow('coi-for-contract')!;
    const ids = wf.steps.map((s) => s.id);
    const review = wf.steps.find((s) => s.kind === 'manual' && ids.indexOf(s.id) > ids.indexOf('analyze') && ids.indexOf(s.id) < ids.indexOf('generate'));
    expect(review).toBeDefined();
    expect(review!.instruction).toMatch(/gap/i);
    expect(review!.instruction).toMatch(/policy-change/);
  });

  it('switch-broker confirms the signature from a fresh status read, never the saved recheck (codex round 4)', () => {
    const onFile = findWorkflow('switch-broker')!.steps.find((s) => s.id === 'on-file')!;
    expect(onFile.instruction).toMatch(/delegance bor status/);
  });

  it('get-insured waits for carrier premiums before it compares or binds', () => {
    const wf = findWorkflow('get-insured')!;
    const step = (id: string) => wf.steps.find((s) => s.id === id)!;
    expect(step('submit').argv).not.toContain('--no-wait');
    expect(step('compare').argv).toContain('--wait');
    const ids = wf.steps.map((s) => s.id);
    expect(ids.indexOf('compare')).toBeLessThan(ids.indexOf('bind'));
  });

  it('has at least the nine customer workflows', () => {
    expect(WORKFLOWS.map((w) => w.name)).toEqual(expect.arrayContaining([
      'get-insured', 'coi-for-contract', 'policy-change', 'renewal-review', 'switch-broker', 'bond', 'claim', 'add-teammate', 'pay-premium',
    ]));
  });

  it('every step runs a real command with flags that exist', () => {
    const program = createProgram();
    for (const wf of WORKFLOWS) {
      for (const step of wf.steps) {
        if (!step.argv) continue;
        // Longest command path the argv names.
        let cmd: Command | undefined;
        let i = 0;
        for (; i < step.argv.length; i += 1) {
          const next = find(program, step.argv.slice(0, i + 1));
          if (!next) break;
          cmd = next;
        }
        expect({ wf: wf.name, step: step.id, found: Boolean(cmd) }).toEqual({ wf: wf.name, step: step.id, found: true });
        const longs = new Set(cmd!.options.map((o) => o.long));
        for (const token of step.argv.slice(i)) {
          const flag = token.match(/^(--[a-z0-9-]+)/)?.[1];
          if (flag) expect({ wf: wf.name, step: step.id, flag, ok: longs.has(flag) }).toEqual({ wf: wf.name, step: step.id, flag, ok: true });
        }
      }
    }
  });

  it('every value a step needs is a parameter or an earlier output', () => {
    for (const wf of WORKFLOWS) {
      const known = new Set(wf.params.map((p) => p.name));
      for (const step of wf.steps) {
        for (const token of step.argv ?? []) {
          for (const m of token.matchAll(/\{([a-z0-9_]+)(?:\?|\.\.\.)?\}/g)) expect({ wf: wf.name, step: step.id, v: m[1], ok: known.has(m[1]) }).toEqual({ wf: wf.name, step: step.id, v: m[1], ok: true });
        }
        for (const v of Object.keys(step.produces ?? {})) known.add(v);
      }
    }
  });

  it('marks every step that pays, binds, signs, files, invites or requests as acting', () => {
    for (const wf of WORKFLOWS) {
      for (const s of wf.steps) {
        const verb = (s.argv ?? []).slice(0, 3).join(' ');
        if (/^(pay|bind|claim file|quote (start|submit)|team (invite|role)|endorsement request|bor sign|coi (generate|check save)|bond (quote|answer))/.test(verb)) {
          expect({ wf: wf.name, step: s.id, kind: s.kind }).toEqual({ wf: wf.name, step: s.id, kind: 'act' });
        }
      }
    }
  });
});

describe('templates', () => {
  it('fills values, drops an absent optional flag, splits a list, and names what is missing', () => {
    expect(resolveArgv(['coi', 'generate', '--holder-name', '{holder}', '--zip={zip?}', '--policies', '{policies...}'], { holder: 'Acme GC', policies: 'p1, p2' }))
      .toEqual({ argv: ['coi', 'generate', '--holder-name', 'Acme GC', '--policies', 'p1', 'p2'], missing: [] });
    expect(resolveArgv(['claim', 'status', '{claim_id}'], {}).missing).toEqual(['claim_id']);
  });

  it('refuses a value that would read as a flag or holds a control character', () => {
    expect(() => parseParams(['holder=--api-key'])).toThrow(WorkflowError);
    expect(() => parseParams(['holder=a\nb'])).toThrow(WorkflowError);
    expect(() => resolveArgv(['x', '{a}'], { a: '-rf' })).toThrow(WorkflowError);
    expect(() => parseParams(['bad name=x'])).toThrow(WorkflowError);
  });
});

describe('running', () => {
  const okRunner = (data: Record<string, unknown> = {}): StepRunner & { calls: string[][] } => {
    const calls: string[][] = [];
    const r = ((argv: string[]) => { calls.push(argv); return { ok: true, data, exitCode: 0 }; }) as StepRunner & { calls: string[][] };
    r.calls = calls;
    return r;
  };

  it('runs reads, stops before an act with the exact command, runs it on --confirm, then resumes', () => {
    const runner = okRunner({ claimId: 'clm_1' });
    const first = runWorkflow('claim', { param: ['description_file=what.txt'] }, { home, account: ACCOUNT, runner });
    expect(first.next).toMatchObject({ step: 'file', kind: 'act', command: ['delegance', 'claim', 'file', '--description-file', 'what.txt'] });
    expect(runner.calls).toEqual([]); // the coverage read is skipped without a question
    const second = runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner });
    expect(runner.calls).toEqual([['claim', 'file', '--description-file', 'what.txt'], ['claim', 'status', 'clm_1']]);
    expect(second.complete).toBe(true);
    expect(loadState(home, 'claim')?.values.claim_id).toBe('clm_1');
  });

  it('refuses a --confirm for a step that is not next', () => {
    expect(() => runWorkflow('add-teammate', { param: ['email=a@example.com'], confirm: 'role' }, { home, account: ACCOUNT, runner: okRunner() })).toThrow(/not the next step/);
  });

  it('asks for the required parameters first and names them', () => {
    try {
      runWorkflow('coi-for-contract', {}, { home, account: ACCOUNT, runner: okRunner() });
      throw new Error('no throw');
    } catch (e) {
      expect(e).toBeInstanceOf(WorkflowError);
      expect((e as WorkflowError).missing).toEqual(['--param holder']);
    }
  });

  it('refuses to resume under another company, key or base URL', () => {
    runWorkflow('switch-broker', {}, { home, account: ACCOUNT, runner: okRunner() });
    for (const other of [{ ...ACCOUNT, companyId: 'c2' }, { ...ACCOUNT, keyPrefix: 'dlg_zzzzzzzz' }, { ...ACCOUNT, baseUrl: 'https://portal-qa.example' }]) {
      expect(() => runWorkflow('switch-broker', {}, { home, account: other, runner: okRunner() })).toThrow(/workflow reset/);
    }
  });

  it('marks a manual step done with --done and keeps an optional read that failed as not available', () => {
    const wf = findWorkflow('renewal-review')!;
    const state = newState(wf, ACCOUNT);
    const runner: StepRunner = (argv) => (argv[0] === 'coverage' ? { ok: false, error: { code: 'unavailable' }, exitCode: 6 } : { ok: true, data: { result: { login_url: 'https://portal.example/portal/renewals' } }, exitCode: 0 });
    const r = advance(wf, state, { runner });
    expect(r.steps.find((s) => s.id === 'compare')?.status).toBe('unavailable');
    expect(r.next).toMatchObject({ step: 'accept', kind: 'manual' });
    expect(state.values.url).toBe('https://portal.example/portal/renewals');
    expect(advance(wf, state, { runner, done: 'accept' }).complete).toBe(true);
  });

  it('saves progress 0600 through a rename', () => {
    runWorkflow('switch-broker', {}, { home, account: ACCOUNT, runner: okRunner() });
    const file = path.join(home, 'workflows', 'switch-broker.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.join(home, 'workflows')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('shows each finished step\'s result, so the next step can use it', () => {
    const runner = okRunner({ claimId: 'clm_9', questions: [{ id: 'q1' }] });
    runWorkflow('claim', { param: ['description_file=what.txt'] }, { home, account: ACCOUNT, runner });
    const r = runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner });
    expect(r.steps.find((s) => s.id === 'file')?.data).toEqual({ claimId: 'clm_9', questions: [{ id: 'q1' }] });
  });

  it('prints each finished step\'s result for a person, not only for --json (codex round 4)', () => {
    const runner = okRunner({ gaps: ['umbrella limit below 2,000,000'], signingUrl: 'https://sign.example/abc' });
    runWorkflow('coi-for-contract', { param: ['holder=GC Builders'] }, { home, account: ACCOUNT, runner });
    const r = runWorkflow('coi-for-contract', {}, { home, account: ACCOUNT, runner });
    const text = formatReport(r).join('\n');
    expect(text).toContain('umbrella limit below 2,000,000');
    expect(text).toContain('https://sign.example/abc');
    // A long result is cut, with the command that prints it whole.
    const big = okRunner({ blob: 'x'.repeat(5000) });
    const rb = runWorkflow('renewal-review', {}, { home, account: ACCOUNT, runner: big });
    const bigText = formatReport(rb).join('\n');
    expect(bigText.length).toBeLessThan(5000);
    expect(bigText).toContain('delegance workflow status renewal-review --step renewing');
  });

  it('an act that failed without a clear answer can be settled with --done, never only re-run (codex round 4)', () => {
    runWorkflow('claim', { param: ['description_file=what.txt'] }, { home, account: ACCOUNT, runner: okRunner() });
    const lost: StepRunner = () => ({ ok: false, error: { code: 'no_envelope', message: 'timed out' }, exitCode: 1 });
    const failed = runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: lost });
    expect(failed.steps.find((s) => s.id === 'file')?.status).toBe('failed');
    expect(failed.next?.instruction).toMatch(/--done file/);
    const runner = okRunner();
    const after = runWorkflow('claim', { done: 'file', param: ['claim_id=clm_7'] }, { home, account: ACCOUNT, runner });
    expect(after.steps.find((s) => s.id === 'file')?.status).toBe('done');
    expect(runner.calls).toEqual([['claim', 'status', 'clm_7']]);
  });

  it('hands each act one idempotency key per run and arguments, the same on a retry; reads get none (bugbot 4636927857)', () => {
    const seen: Array<{ argv: string[]; key?: string }> = [];
    const flaky: StepRunner = (argv, opts) => {
      seen.push({ argv, key: opts?.idempotencyKey });
      return { ok: false, error: { code: 'no_envelope', message: 'timed out' }, exitCode: 1 };
    };
    runWorkflow('claim', { param: ['description_file=what.txt', 'question=is water damage covered'] }, { home, account: ACCOUNT, runner: flaky });
    runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: flaky });
    runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: flaky });
    const acts = seen.filter((s) => s.argv[0] === 'claim');
    expect(acts).toHaveLength(2);
    expect(acts[0].key).toMatch(/^wf-[A-Za-z0-9-]+-file-[0-9a-f]{16}$/);
    expect(acts[1].key).toBe(acts[0].key);
    expect(seen.filter((s) => s.argv[0] === 'coverage').every((s) => s.key === undefined)).toBe(true);
  });

  it('an act whose input file changed between tries gets a new key; the same bytes keep the key (codex round 5)', () => {
    const file = path.join(home, 'what.txt');
    fs.writeFileSync(file, 'water came through the ceiling');
    const keys: Array<string | undefined> = [];
    const flaky: StepRunner = (argv, opts) => {
      if (argv[0] === 'claim') keys.push(opts?.idempotencyKey);
      return { ok: false, error: { code: 'no_envelope', message: 'timed out' }, exitCode: 1 };
    };
    runWorkflow('claim', { param: [`description_file=${file}`] }, { home, account: ACCOUNT, runner: flaky });
    runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: flaky });
    runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: flaky });
    fs.writeFileSync(file, 'water came through the ceiling on the 3rd floor');
    runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: flaky });
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('a retry refused for a missing key keeps the earlier uncertain outcome of the act (codex full review 14848e6)', () => {
    runWorkflow('claim', { param: ['description_file=what.txt'] }, { home, account: ACCOUNT, runner: okRunner() });
    const lost: StepRunner = () => ({ ok: false, error: { code: 'no_envelope', message: 'timed out' }, exitCode: 1 });
    runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: lost });
    const noKey: StepRunner = () => ({ ok: false, error: { code: 'api_key_required' }, exitCode: 3 });
    const r = runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: noKey });
    expect(r.next?.needsLogin).toBe(true);
    expect(loadState(home, 'claim')?.steps.file).toMatchObject({ status: 'failed', error: { code: 'no_envelope' } });
    // A first try refused for a key still leaves no record.
    runWorkflow('add-teammate', { param: ['email=a@example.com'] }, { home, account: ACCOUNT, runner: okRunner() });
    runWorkflow('add-teammate', { confirm: 'invite' }, { home, account: ACCOUNT, runner: noKey });
    expect(loadState(home, 'add-teammate')?.steps.invite).toBeUndefined();
  });

  it('a failed act asks to be checked and settled on the next run, and settling it asks for its values without failing (bugbot 4636984748)', () => {
    runWorkflow('claim', { param: ['description_file=what.txt'] }, { home, account: ACCOUNT, runner: okRunner() });
    const lost: StepRunner = () => ({ ok: false, error: { code: 'no_envelope', message: 'timed out' }, exitCode: 1 });
    runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: lost });
    const runner = okRunner();
    const later = runWorkflow('claim', {}, { home, account: ACCOUNT, runner });
    expect(runner.calls).toEqual([]);
    expect(later.next).toMatchObject({ step: 'file', kind: 'act' });
    expect(later.next?.continueWith).toEqual(['delegance', 'workflow', 'run', 'claim', '--done', 'file']);
    expect(later.next?.instruction).toMatch(/--confirm file/);
    const asks = runWorkflow('claim', { done: 'file' }, { home, account: ACCOUNT, runner });
    expect(asks.next).toMatchObject({ step: 'file', needs: ['claim_id'] });
    expect(failedStep(asks)).toBeNull();
    expect(asks.steps.find((s) => s.id === 'file')?.status).toBe('in_flight');
  });

  it('quotes the printed command so a copied value cannot run in a shell', () => {
    const r = runWorkflow('add-teammate', { param: ["email=a@example.com", "first_name=O'Brien $(id)"] }, { home, account: ACCOUNT, runner: okRunner() });
    expect(r.next?.commandLine).toBe(shellLine(r.next!.command!));
    expect(r.next?.commandLine).toContain("'O'\\''Brien $(id)'");
  });

  it('refuses to change a parameter a finished step used', () => {
    runWorkflow('switch-broker', { param: ['signer_name=Ann'] }, { home, account: ACCOUNT, runner: okRunner() });
    runWorkflow('switch-broker', { confirm: 'sign' }, { home, account: ACCOUNT, runner: okRunner() });
    expect(() => runWorkflow('switch-broker', { param: ['signer_name=Bob'] }, { home, account: ACCOUNT, runner: okRunner() })).toThrow(/workflow reset/);
  });

  it('a keyless run with nothing saved yet goes on under a key, then holds to that key', () => {
    const keyless = { baseUrl: ACCOUNT.baseUrl, companyId: null, keyPrefix: 'keyless' };
    const needsKey: StepRunner = () => ({ ok: false, error: { code: 'api_key_required' }, exitCode: 3 });
    runWorkflow('switch-broker', {}, { home, account: keyless, runner: needsKey });
    expect(() => runWorkflow('switch-broker', {}, { home, account: ACCOUNT, runner: okRunner() })).not.toThrow();
    expect(loadState(home, 'switch-broker')?.account.keyPrefix).toBe(ACCOUNT.keyPrefix);
    expect(() => runWorkflow('switch-broker', {}, { home, account: { ...ACCOUNT, keyPrefix: 'dlg_zzzzzzzz' }, runner: okRunner() })).toThrow(/workflow reset/);
  });

  it('a step skipped for a missing value comes back once the value is given', () => {
    const runner = okRunner();
    runWorkflow('add-teammate', { param: ['email=a@example.com'] }, { home, account: ACCOUNT, runner });
    const done = runWorkflow('add-teammate', { confirm: 'invite' }, { home, account: ACCOUNT, runner });
    expect(done.complete).toBe(true);
    expect(done.steps.find((s) => s.id === 'role')?.status).toBe('skipped');
    const later = runWorkflow('add-teammate', { param: ['user_id=u1', 'new_role=admin'] }, { home, account: ACCOUNT, runner });
    expect(later.next).toMatchObject({ step: 'role', kind: 'act', command: ['delegance', 'team', 'role', 'u1', 'admin'] });
  });

  it('refuses a second run of the same workflow while one holds the lock', () => {
    const release = acquireRunLock(home, 'claim');
    expect(() => runWorkflow('claim', { param: ['description_file=a.txt'] }, { home, account: ACCOUNT, runner: okRunner() })).toThrow(/in progress/);
    release();
    expect(() => runWorkflow('claim', { param: ['description_file=a.txt'] }, { home, account: ACCOUNT, runner: okRunner() })).not.toThrow();
  });

  it('refuses a parameter that would stand in for an earlier step\'s result', () => {
    expect(() => runWorkflow('claim', { param: ['description_file=a.txt', 'claim_id=clm_other'] }, { home, account: ACCOUNT, runner: okRunner() })).toThrow(/earlier step/);
  });

  it('refuses adding an optional value a finished step could have used', () => {
    runWorkflow('get-insured', { param: ['coverage=gl', 'state=TX'] }, { home, account: ACCOUNT, runner: okRunner() });
    expect(() => runWorkflow('get-insured', { param: ['description=bakery'] }, { home, account: ACCOUNT, runner: okRunner() })).toThrow(/workflow reset/);
  });

  it('refuses a --confirm given before the reads ahead of it have run and been shown', () => {
    const runner = okRunner();
    expect(() => runWorkflow('add-teammate', { param: ['email=a@example.com'], confirm: 'invite' }, { home, account: ACCOUNT, runner })).toThrow(/not the next step/);
    expect(runner.calls).toEqual([]);
    // After the read ran and stopped before the invite, the confirm is accepted.
    runWorkflow('add-teammate', { param: ['email=a@example.com'] }, { home, account: ACCOUNT, runner });
    expect(runWorkflow('add-teammate', { confirm: 'invite' }, { home, account: ACCOUNT, runner }).steps.find((s) => s.id === 'invite')?.status).toBe('done');
  });

  it('names a failed step on the report, so the command can exit nonzero', () => {
    const runner: StepRunner = () => ({ ok: false, error: { code: 'api_error', message: 'boom' }, exitCode: 1 });
    const r = runWorkflow('switch-broker', {}, { home, account: ACCOUNT, runner });
    expect(failedStep(r)).toMatchObject({ id: 'status', error: { code: 'api_error' } });
    expect(failedStep(runWorkflow('switch-broker', {}, { home, account: ACCOUNT, runner: okRunner() }))).toBeNull();
  });

  it('a step that needs a key stops for sign-in instead of failing', () => {
    const runner: StepRunner = () => ({ ok: false, error: { code: 'api_key_required', message: 'Needs an API key' }, exitCode: 3 });
    const r = runWorkflow('switch-broker', {}, { home, account: ACCOUNT, runner });
    expect(failedStep(r)).toBeNull();
    expect(r.next).toMatchObject({ step: 'status', needsLogin: true });
    expect(loadState(home, 'switch-broker')?.steps.status).toBeUndefined();
  });

  it('records an act as in flight before it runs, and never reruns an interrupted act by itself', () => {
    const calls: string[][] = [];
    const crash: StepRunner = (argv) => {
      calls.push(argv);
      expect(loadState(home, 'claim')?.steps.file?.status).toBe('in_flight');
      throw new Error('killed');
    };
    runWorkflow('claim', { param: ['description_file=what.txt'] }, { home, account: ACCOUNT, runner: okRunner() });
    expect(() => runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: crash })).toThrow(/killed/);
    expect(calls).toHaveLength(1);
    const runner = okRunner({ claimId: 'clm_1' });
    const again = runWorkflow('claim', {}, { home, account: ACCOUNT, runner });
    expect(runner.calls).toEqual([]);
    expect(again.next).toMatchObject({ step: 'file', kind: 'act' });
    expect(again.next?.instruction).toMatch(/may already have run/);
    expect(again.next?.continueWith).toEqual(expect.arrayContaining(['--done', 'file']));
    // The person checked: it did run. Marking it done asks for the claim id
    // it returned, since "track" needs it and the interrupted act never saved it.
    const asks = runWorkflow('claim', { done: 'file' }, { home, account: ACCOUNT, runner });
    expect(asks.steps.find((s) => s.id === 'file')?.status).toBe('in_flight');
    expect(asks.next).toMatchObject({ step: 'file', needs: ['claim_id'] });
    expect(asks.next?.continueWith).toEqual(['delegance', 'workflow', 'run', 'claim', '--done', 'file', '--param', 'claim_id=<value>']);
    expect(runner.calls).toEqual([]);
    const after = runWorkflow('claim', { done: 'file', param: ['claim_id=clm_9'] }, { home, account: ACCOUNT, runner });
    expect(after.steps.find((s) => s.id === 'file')?.status).toBe('done');
    expect(runner.calls).toEqual([['claim', 'status', 'clm_9']]);
    expect(loadState(home, 'claim')?.values.claim_id).toBe('clm_9');
  });

  it('a produced value is still reserved from --param unless it settles that in-flight act', () => {
    runWorkflow('claim', { param: ['description_file=what.txt'] }, { home, account: ACCOUNT, runner: okRunner() });
    expect(() => runWorkflow('claim', { param: ['claim_id=clm_9'] }, { home, account: ACCOUNT, runner: okRunner() })).toThrow(/earlier step's result/);
    // --done on a step that is not in flight does not open the reservation either.
    expect(() => runWorkflow('claim', { done: 'file', param: ['claim_id=clm_9'] }, { home, account: ACCOUNT, runner: okRunner() })).toThrow(WorkflowError);
  });

  it('settling an in-flight act refuses an unsafe produced value', () => {
    runWorkflow('claim', { param: ['description_file=what.txt'] }, { home, account: ACCOUNT, runner: okRunner() });
    expect(() => runWorkflow('claim', { confirm: 'file' }, { home, account: ACCOUNT, runner: () => { throw new Error('killed'); } })).toThrow(/killed/);
    expect(() => runWorkflow('claim', { done: 'file', param: ['claim_id=--all'] }, { home, account: ACCOUNT, runner: okRunner() })).toThrow(/flag/);
  });
});

describe('workflow run command', () => {
  it('exits 1 when a required step failed, and 0 when it did not', async () => {
    const failing: StepRunner = () => ({ ok: false, error: { code: 'api_error', message: 'boom' }, exitCode: 1 });
    const bad = await runWorkflowCommand('switch-broker', {}, { home, account: ACCOUNT, runner: failing, print: () => {} });
    expect(bad.exitCode).toBe(1);
    const good = await runWorkflowCommand('switch-broker', {}, { home, account: ACCOUNT, runner: () => ({ ok: true, data: {}, exitCode: 0 }), print: () => {} });
    expect(good.exitCode).toBe(0);
  });

  it('offers the browser login for a keyed step when someone can answer, then runs the step', async () => {
    const keyless = { baseUrl: ACCOUNT.baseUrl, companyId: null, keyPrefix: 'keyless' };
    let signedIn = false;
    const runner: StepRunner = () => (signedIn ? { ok: true, data: {}, exitCode: 0 } : { ok: false, error: { code: 'api_key_required' }, exitCode: 3 });
    const login = vi.fn(async () => { signedIn = true; });
    const r = await runWorkflowCommand('switch-broker', {}, { home, account: keyless, runner, canPrompt: () => true, login, accountAfterLogin: () => ACCOUNT, print: () => {} });
    expect(login).toHaveBeenCalledTimes(1);
    expect(r.exitCode).toBe(0);
    expect(r.report.steps.find((s) => s.id === 'status')?.status).toBe('done');
  });

  it('without a terminal, a keyed step ends in the sign-in instruction (exit 3), not a failed step', async () => {
    const runner: StepRunner = () => ({ ok: false, error: { code: 'api_key_required' }, exitCode: 3 });
    const login = vi.fn(async () => {});
    const r = await runWorkflowCommand('switch-broker', {}, { home, account: ACCOUNT, runner, canPrompt: () => false, login, print: () => {} });
    expect(login).not.toHaveBeenCalled();
    expect(r.exitCode).toBe(3);
    expect(failedStep(r.report)).toBeNull();
  });
});

describe('keyless runs', () => {
  const okRun: StepRunner = () => ({ ok: true, data: { quoteId: 'q-1' }, exitCode: 0 });
  const keyless = { baseUrl: ACCOUNT.baseUrl, companyId: null, keyPrefix: 'keyless' };

  it('a keyed account adopts a keyless run only when its own signup claimed the run\'s quote', () => {
    runWorkflow('get-insured', { param: ['coverage=gl', 'state=TX', 'business=B', 'street=1 Main', 'city=Austin', 'zip=78701'] }, { home, account: keyless, runner: okRun });
    runWorkflow('get-insured', { confirm: 'start' }, { home, account: keyless, runner: okRun });
    expect(loadState(home, 'get-insured')?.values.quote_id).toBe('q-1');
    const other = { ...ACCOUNT, companyId: 'c-other' };
    expect(() => runWorkflow('get-insured', {}, { home, account: other, runner: okRun, claimedCompanyFor: () => 'c1' })).toThrow(/workflow reset/);
    expect(() => runWorkflow('get-insured', {}, { home, account: other, runner: okRun, claimedCompanyFor: () => null })).toThrow(/workflow reset/);
    expect(() => runWorkflow('get-insured', {}, { home, account: ACCOUNT, runner: okRun, claimedCompanyFor: (q) => (q === 'q-1' ? 'c1' : null) })).not.toThrow();
    expect(loadState(home, 'get-insured')?.account).toEqual(ACCOUNT);
  });

  it('a keyless run whose act ran and whose quote no signup claimed is not adopted', () => {
    runWorkflow('get-insured', { param: ['coverage=gl', 'state=TX', 'business=B', 'street=1 Main', 'city=Austin', 'zip=78701'] }, { home, account: keyless, runner: okRun });
    runWorkflow('get-insured', { confirm: 'start' }, { home, account: keyless, runner: okRun });
    expect(() => runWorkflow('get-insured', {}, { home, account: ACCOUNT, runner: okRun, claimedCompanyFor: () => null })).toThrow(/workflow reset/);
  });

  it('a keyless run whose act failed is not adopted without a claimed quote: the write may have landed (codex full review 14848e6)', () => {
    const params = ['coverage=gl', 'state=TX', 'business=B', 'street=1 Main', 'city=Austin', 'zip=78701'];
    runWorkflow('get-insured', { param: params }, { home, account: keyless, runner: okRun });
    const lost: StepRunner = () => ({ ok: false, error: { code: 'no_envelope', message: 'timed out' }, exitCode: 1 });
    runWorkflow('get-insured', { confirm: 'start' }, { home, account: keyless, runner: lost });
    expect(loadState(home, 'get-insured')?.steps.start?.status).toBe('failed');
    expect(() => runWorkflow('get-insured', {}, { home, account: ACCOUNT, runner: okRun, claimedCompanyFor: () => null })).toThrow(/workflow reset/);
  });

  it('a keyless run that saved only reads is adopted by the key signed in mid-workflow (bugbot 4604374768)', async () => {
    // get-insured's first reads run without a key; "start" then needs one.
    let signedIn = false;
    const runner: StepRunner = (argv) => {
      if (argv[1] === 'start' && !signedIn) return { ok: false, error: { code: 'api_key_required' }, exitCode: 3 };
      return { ok: true, data: { quoteId: 'q-1' }, exitCode: 0 };
    };
    const params = ['coverage=gl', 'state=TX', 'business=B', 'street=1 Main', 'city=Austin', 'zip=78701'];
    runWorkflow('get-insured', { param: params }, { home, account: keyless, runner });
    expect(loadState(home, 'get-insured')?.steps.needs?.status).toBe('done');
    const login = vi.fn(async () => { signedIn = true; });
    const r = await runWorkflowCommand('get-insured', { confirm: 'start' }, { home, account: keyless, runner, canPrompt: () => true, login, accountAfterLogin: () => ACCOUNT, claimedCompanyFor: () => null, print: () => {} });
    expect(login).toHaveBeenCalledTimes(1);
    expect(r.exitCode).toBe(0);
    expect(r.report.steps.find((s) => s.id === 'start')?.status).toBe('done');
    expect(loadState(home, 'get-insured')?.account).toEqual(ACCOUNT);
  });
});

describe('saved state', () => {
  it('a missing state file is a new run; an unreadable or corrupt one refuses instead of starting over', () => {
    expect(loadState(home, 'claim')).toBeNull();
    fs.mkdirSync(path.join(home, 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(home, 'workflows', 'claim.json'), '{"steps": {"file": {"status": "done"');
    expect(() => loadState(home, 'claim')).toThrow(expect.objectContaining({ code: 'workflow_state_unreadable' }));
    const runner = vi.fn(() => ({ ok: true, data: {}, exitCode: 0 }));
    expect(() => runWorkflow('claim', { param: ['description_file=a.txt'] }, { home, account: ACCOUNT, runner })).toThrow(/workflow reset claim/);
    expect(runner).not.toHaveBeenCalled();
    // The corrupt file is kept for the person to look at, until they reset it.
    expect(fs.readFileSync(path.join(home, 'workflows', 'claim.json'), 'utf8')).toMatch(/^\{"steps"/);
    expect(resetWorkflow(home, 'claim')).toBe(true);
    expect(loadState(home, 'claim')).toBeNull();
  });

  it('a state file that parses to something other than a run refuses too', () => {
    fs.mkdirSync(path.join(home, 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(home, 'workflows', 'claim.json'), 'null');
    expect(() => loadState(home, 'claim')).toThrow(expect.objectContaining({ code: 'workflow_state_unreadable' }));
  });
});

describe('run lock', () => {
  const lockFile = (): string => path.join(home, 'workflows', 'claim.lock');

  it('takes over a lock whose process has exited, at any age', () => {
    fs.mkdirSync(path.join(home, 'workflows'), { recursive: true });
    fs.writeFileSync(lockFile(), JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), token: 'dead' }));
    const release = acquireRunLock(home, 'claim');
    release();
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('never takes over a lock a live process holds, however old', () => {
    const release = acquireRunLock(home, 'claim');
    const old = new Date(Date.now() - 6 * 60 * 60 * 1000);
    fs.utimesSync(lockFile(), old, old);
    expect(() => acquireRunLock(home, 'claim')).toThrow(/in progress/);
    release();
  });

  it('releases only its own lock', () => {
    const release = acquireRunLock(home, 'claim');
    fs.writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'someone-else' }));
    release();
    expect(fs.existsSync(lockFile())).toBe(true);
  });

  it('reset clears a dead run\'s lock and refuses while a live run holds it', () => {
    runWorkflow('claim', { param: ['description_file=a.txt'] }, { home, account: ACCOUNT, runner: () => ({ ok: true, data: {}, exitCode: 0 }) });
    const release = acquireRunLock(home, 'claim');
    expect(() => resetWorkflow(home, 'claim')).toThrow(/in progress/);
    release();
    fs.writeFileSync(lockFile(), JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), token: 'dead' }));
    expect(resetWorkflow(home, 'claim')).toBe(true);
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(loadState(home, 'claim')).toBeNull();
  });

  describe('with the lock seams', () => {
    afterEach(() => {
      lockHooks.beforeTakeover = undefined;
      lockHooks.processStart = defaultLockHooks.processStart;
    });
    const writeDead = (): void => {
      fs.mkdirSync(path.join(home, 'workflows'), { recursive: true });
      fs.writeFileSync(lockFile(), JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), token: 'dead' }));
    };

    it('two runners that both saw the same dead lock: only one takes it over', () => {
      writeDead();
      let rivalRelease: (() => void) | null = null;
      // The rival inspects the same dead lock, then wins the takeover first.
      lockHooks.beforeTakeover = () => {
        lockHooks.beforeTakeover = undefined;
        rivalRelease = acquireRunLock(home, 'claim');
      };
      expect(() => acquireRunLock(home, 'claim')).toThrow(/in progress/);
      expect(rivalRelease).not.toBeNull();
      const held = JSON.parse(fs.readFileSync(lockFile(), 'utf8'));
      expect(held.token).not.toBe('dead');
      rivalRelease!();
      expect(fs.existsSync(lockFile())).toBe(false);
    });

    it('reset never removes a lock a run took while reset was looking', () => {
      runWorkflow('claim', { param: ['description_file=a.txt'] }, { home, account: ACCOUNT, runner: () => ({ ok: true, data: {}, exitCode: 0 }) });
      writeDead();
      let runRelease: (() => void) | null = null;
      lockHooks.beforeTakeover = () => {
        lockHooks.beforeTakeover = undefined;
        runRelease = acquireRunLock(home, 'claim');
      };
      expect(() => resetWorkflow(home, 'claim')).toThrow(/in progress/);
      expect(fs.existsSync(lockFile())).toBe(true);
      expect(loadState(home, 'claim')).not.toBeNull();
      runRelease!();
    });

    it('a live pid that is not the process that took the lock (a reused pid) does not hold it', () => {
      lockHooks.processStart = () => 'Thu Nov 19 23:00:00 2026';
      fs.mkdirSync(path.join(home, 'workflows'), { recursive: true });
      fs.writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'old', started: 'Thu Jan  1 00:00:00 2026' }));
      const release = acquireRunLock(home, 'claim');
      expect(JSON.parse(fs.readFileSync(lockFile(), 'utf8'))).toMatchObject({ pid: process.pid, started: 'Thu Nov 19 23:00:00 2026' });
      release();
    });

    it('the same live process still holds its lock', () => {
      lockHooks.processStart = () => 'Thu Nov 19 23:00:00 2026';
      const release = acquireRunLock(home, 'claim');
      expect(() => acquireRunLock(home, 'claim')).toThrow(/in progress/);
      release();
    });
  });
});
