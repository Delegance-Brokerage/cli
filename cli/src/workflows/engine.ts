/**
 * Runs a workflow (definitions.ts) one step at a time and remembers where it
 * stopped, so the next `workflow run` resumes.
 *
 * Safety rules (spec 2026-11-10-cli-customer-parity-design.md, decision 3):
 *   - a step is an argument array run as a child `delegance` process with no
 *     shell; a value that starts with "-" or holds a control character is
 *     refused, so a value can never become a flag;
 *   - a read step runs by itself; an `act` step runs only when the caller
 *     names it with --confirm, and only when it is the next step;
 *   - progress is saved per workflow in ~/.delegance/workflows (0600, temp
 *     file then rename) with the API base URL, the company and the key's
 *     public prefix; resuming under another account refuses.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { spawnSync } from 'child_process';
import type { Workflow, WorkflowStep } from './definitions';
import { EXIT } from '../utils/envelope';

/** A child's exit for a missing or insufficient credential. */
const EXIT_AUTH = EXIT.auth;

/**
 * `in_flight`: an act was handed to its child process and the run has not
 * recorded how it ended (the parent was interrupted). It is never rerun by
 * itself: the person checks, then marks it --done or runs it again with --confirm.
 */
export type StepStatus = 'pending' | 'done' | 'skipped' | 'failed' | 'unavailable' | 'in_flight';

export interface StepRecord {
  status: StepStatus;
  at?: string;
  /** The JSON `data` the step returned (reads and acts), kept for later steps. */
  data?: unknown;
  error?: { code?: string; message?: string };
}

export interface RunState {
  workflow: string;
  version: number;
  runId: string;
  account: AccountKey;
  params: Record<string, string>;
  values: Record<string, string>;
  steps: Record<string, StepRecord>;
  updatedAt: string;
}

export interface AccountKey {
  baseUrl: string;
  companyId: string | null;
  /** The key's public prefix (dlg_xxxxxxxx), never the secret; "keyless" without one. */
  keyPrefix: string;
}

export interface NextStep {
  step: string;
  title: string;
  kind: WorkflowStep['kind'];
  /** The exact command to run next, as arguments, when the step has one and every value is known. */
  command?: string[];
  /** The same, quoted for a shell, safe to copy. */
  commandLine?: string;
  /** Values the step still needs: pass them with --param name=value. */
  needs?: string[];
  instruction?: string;
  /** The step needs an API key this machine lacks: sign in, then run again. */
  needsLogin?: boolean;
  /** How to continue through the workflow. */
  continueWith: string[];
}

export interface RunReport {
  workflow: string;
  title: string;
  runId: string;
  complete: boolean;
  steps: Array<{ id: string; title: string; kind: string; status: StepStatus; error?: StepRecord['error']; data?: unknown; dataTruncated?: string }>;
  next: NextStep | null;
  values: Record<string, string>;
}

export class WorkflowError extends Error {
  constructor(public code: string, message: string, public missing: string[] = []) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export function stateDir(home: string): string {
  return path.join(home, 'workflows');
}

function stateFile(home: string, workflow: string): string {
  return path.join(stateDir(home), `${workflow}.json`);
}

/**
 * The saved run, or null when this workflow has none. A file that exists but
 * cannot be read or is not a run refuses: starting over from it could repeat
 * an act whose completion it recorded.
 */
export function loadState(home: string, workflow: string): RunState | null {
  const unreadable = (why: string): WorkflowError => new WorkflowError(
    'workflow_state_unreadable',
    `The saved progress of "${workflow}" (${stateFile(home, workflow)}) ${why}. Check what already ran, then start over with "delegance workflow reset ${workflow}".`,
  );
  let text: string;
  try {
    text = fs.readFileSync(stateFile(home, workflow), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw unreadable(`cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw unreadable('is not valid JSON');
  }
  const run = doc as Partial<RunState> | null;
  if (!run || typeof run !== 'object' || Array.isArray(run) || !run.steps || typeof run.steps !== 'object' || !run.account || typeof run.account !== 'object') {
    throw unreadable('is not a saved run');
  }
  return { params: {}, values: {}, ...run } as RunState;
}

export function saveState(home: string, state: RunState): void {
  const dir = stateDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = stateFile(home, state.workflow);
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function resetState(home: string, workflow: string): boolean {
  try {
    fs.unlinkSync(stateFile(home, workflow));
    return true;
  } catch {
    return false;
  }
}

export function newState(wf: Workflow, account: AccountKey): RunState {
  return { workflow: wf.name, version: wf.version, runId: randomUUID(), account, params: {}, values: {}, steps: {}, updatedAt: new Date().toISOString() };
}

/** The company a signup on this machine carried a keyless quote into, or null. */
export type ClaimedCompanyLookup = (quoteId: string) => string | null;

/**
 * Refuse a resume under another account, environment or workflow version.
 * One change is allowed: a run started with no key (keyless quoting) may go
 * on under a key on the same base URL when that cannot hand one account's
 * results to another: no act in the run has run (its saved results are
 * keyless reads, which belong to no account, such as "quote needs" before the
 * in-workflow sign-in), or the run's quote is a keyless quote this machine's
 * signup carried into the key's own company. The saved account then becomes
 * that key and company.
 */
export function assertSameRun(state: RunState, wf: Workflow, account: AccountKey, claimedCompanyFor?: ClaimedCompanyLookup): void {
  if (state.version === wf.version && state.account.baseUrl === account.baseUrl && state.account.keyPrefix === 'keyless' && account.keyPrefix !== 'keyless') {
    const actRan = Object.entries(state.steps).some(([id, s]) => {
      // A failed act counts too: its write may have landed before the answer was lost.
      if (s.status !== 'done' && s.status !== 'in_flight' && s.status !== 'failed') return false;
      // A step this version does not name is judged as an act.
      return wf.steps.find((st) => st.id === id)?.kind !== 'read';
    });
    const quoteId = state.values.quote_id;
    const claimedHere = Boolean(quoteId && account.companyId && claimedCompanyFor?.(quoteId) === account.companyId);
    if (!actRan || claimedHere) {
      state.account = { ...account };
      return;
    }
    throw new WorkflowError('workflow_account_mismatch', `Cannot resume "${wf.name}" under this key: the run started without one, and its quote was not carried into this key's company by a signup on this machine. Start over with "delegance workflow reset ${wf.name}".`);
  }
  const why = state.version !== wf.version
    ? 'the workflow changed since this run started'
    : state.account.baseUrl !== account.baseUrl
      ? `this run started against ${state.account.baseUrl}`
      : state.account.companyId !== account.companyId
        ? 'this run started for another company'
        : state.account.keyPrefix !== account.keyPrefix
          ? 'this run started under another key'
          : null;
  if (why) throw new WorkflowError('workflow_account_mismatch', `Cannot resume "${wf.name}": ${why}. Start over with "delegance workflow reset ${wf.name}".`);
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

const VALUE_NAME = /^[a-z][a-z0-9_]*$/;

/** A value a template may insert: no leading "-", no control characters. */
export function assertSafeValue(name: string, value: string): void {
  if (value.startsWith('-')) throw new WorkflowError('unsafe_value', `The value of ${name} starts with "-", which would read as a flag. Refused.`);
  // eslint-disable-next-line no-control-regex -- refuse control characters in a value
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new WorkflowError('unsafe_value', `The value of ${name} holds a control character. Refused.`);
}

export function parseParams(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const eq = p.indexOf('=');
    if (eq <= 0) throw new WorkflowError('invalid_param', `--param takes name=value, got "${p}"`, ['--param']);
    const name = p.slice(0, eq).trim().replace(/-/g, '_');
    if (!VALUE_NAME.test(name)) throw new WorkflowError('invalid_param', `Bad parameter name "${p.slice(0, eq)}"`, ['--param']);
    const value = p.slice(eq + 1);
    assertSafeValue(name, value);
    out[name] = value;
  }
  return out;
}

/**
 * Resolve a step's argv. Returns the arguments, or the value names still
 * missing. `{name...}` splits a comma list into several arguments.
 */
export function resolveArgv(argv: string[], values: Record<string, string>): { argv: string[]; missing: string[] } {
  const out: string[] = [];
  const missing: string[] = [];
  for (const token of argv) {
    const opt = token.match(/^(--[a-z0-9-]+)=\{([a-z0-9_]+)\?\}$/);
    if (opt) {
      const v = values[opt[2]];
      if (v !== undefined && v !== '') {
        assertSafeValue(opt[2], v);
        out.push(opt[1], v);
      }
      continue;
    }
    const req = token.match(/^\{([a-z0-9_]+)(\.\.\.)?\}$/);
    if (req) {
      const v = values[req[1]];
      if (v === undefined || v === '') {
        missing.push(req[1]);
        continue;
      }
      const parts = req[2] ? v.split(',').map((s) => s.trim()).filter(Boolean) : [v];
      for (const part of parts) {
        assertSafeValue(req[1], part);
        out.push(part);
      }
      continue;
    }
    out.push(token);
  }
  return { argv: out, missing };
}

function pick(data: unknown, dotted: string): unknown {
  let cur: unknown = data;
  for (const k of dotted.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** The values a step's output produces, by its `produces` paths. */
export function producedValues(step: WorkflowStep, data: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, paths] of Object.entries(step.produces ?? {})) {
    for (const p of paths) {
      const v = pick(data, p);
      if (typeof v === 'string' && v) { out[name] = v; break; }
      if (typeof v === 'number') { out[name] = String(v); break; }
    }
  }
  return out;
}

/** One argument, quoted for a POSIX shell, so a printed command copies safely. */
export function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function shellLine(argv: string[]): string {
  return argv.map(shellQuote).join(' ');
}

/**
 * Values earlier steps produce; a --param may never stand in for one, except
 * to settle the act that produces it (settleableNames).
 */
export function producedNames(wf: Workflow): Set<string> {
  return new Set(wf.steps.flatMap((st) => Object.keys(st.produces ?? {})));
}

/**
 * The values an act produces that a later step requires (a `{name}` or
 * `{name...}` token, not an optional `{name?}`). Settling the act after an
 * interrupted run needs each of them, or the later step could never run.
 */
export function requiredProducedValues(wf: Workflow, step: WorkflowStep): string[] {
  const produced = Object.keys(step.produces ?? {});
  if (!produced.length) return [];
  const later = wf.steps.slice(wf.steps.indexOf(step) + 1);
  const required = new Set<string>();
  for (const st of later) for (const token of st.argv ?? []) for (const m of token.matchAll(/\{([a-z0-9_]+)(\.\.\.)?\}/g)) required.add(m[1]);
  return produced.filter((n) => required.has(n));
}

/**
 * The produced values a `--done <step>` may carry: only when `step` is an act
 * left in flight by an interrupted run, and only the values it produces.
 */
export function settleableNames(wf: Workflow, state: RunState, done: string | undefined): Set<string> {
  const step = done ? wf.steps.find((s) => s.id === done) : undefined;
  if (!step || !isUnsettledAct(step, state)) return new Set();
  return new Set(Object.keys(step.produces ?? {}));
}

/**
 * An act whose outcome the run cannot know: left in flight by an interrupted
 * run, or failed. A failure can come after the write landed (a timeout, a
 * lost response), so the person may settle either with --done once they
 * checked it ran, instead of running it again.
 */
export function isUnsettledAct(step: WorkflowStep, state: RunState): boolean {
  const status = state.steps[step.id]?.status;
  return step.kind === 'act' && (status === 'in_flight' || status === 'failed');
}

/**
 * `started` is the owning process's start time as `ps` prints it, so a pid
 * the system later reuses for another process does not keep the lock.
 */
interface LockOwner { pid: number; host: string; token: string; started: string | null }

/** A process's start time as `ps -o lstart=` prints it, or null when it cannot be read. */
function psStartTime(pid: number): string | null {
  if (process.platform === 'win32') return null;
  try {
    const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } });
    const out = r.status === 0 ? r.stdout.trim().replace(/\s+/g, ' ') : '';
    return out || null;
  } catch {
    return null;
  }
}

export interface LockHooks {
  /** A process's start time, comparable between two calls; null when unknown. */
  processStart: (pid: number) => string | null;
  /** Test seam: runs after a stale lock was inspected and before its takeover. */
  beforeTakeover?: () => void;
}

export const defaultLockHooks: Readonly<LockHooks> = { processStart: psStartTime };

/** The lock's probes. Tests replace them; nothing else does. */
export const lockHooks: LockHooks = { ...defaultLockHooks };

function lockPath(home: string, workflow: string): string {
  return path.join(stateDir(home), `${workflow}.lock`);
}

function readLockText(lock: string): string | null {
  try { return fs.readFileSync(lock, 'utf8'); } catch { return null; }
}

function parseLockOwner(text: string | null): LockOwner | null {
  if (text === null) return null;
  try {
    const doc = JSON.parse(text) as Partial<LockOwner> | number;
    if (typeof doc === 'number') return { pid: doc, host: os.hostname(), token: '', started: null }; // a lock an older CLI wrote
    if (doc && typeof doc.pid === 'number') {
      return { pid: doc.pid, host: String(doc.host ?? ''), token: String(doc.token ?? ''), started: typeof doc.started === 'string' && doc.started ? doc.started : null };
    }
  } catch { /* unreadable: judged by age */ }
  return null;
}

/**
 * Whether the lock's run may still be going. On this host the owning process
 * answers it: a live pid holds the lock however long its steps take, and a
 * dead one (Ctrl+C, a crash) releases it at once. A live pid whose start time
 * differs from the one the lock recorded is another process that reused the
 * pid, so it does not hold the lock. A lock from another host or one that
 * cannot be read falls back to its age.
 */
function lockHeld(lock: string, text: string | null, staleMs: number): boolean {
  let age: number;
  try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { return false; }
  const owner = parseLockOwner(text);
  if (!owner || owner.host !== os.hostname()) return age <= staleMs;
  try {
    process.kill(owner.pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  if (!owner.started) return true;
  const now = lockHooks.processStart(owner.pid);
  return now === null || now === owner.started;
}

const busy = (workflow: string): WorkflowError => new WorkflowError('workflow_busy', `Another "${workflow}" run is in progress on this machine. Wait for it, then run again.`);

/** How long a takeover guard may stand before another process clears it (its owner died mid-takeover). */
const TAKEOVER_GUARD_STALE_MS = 30 * 1000;

/**
 * Removes a stale lock only while it is still the lock that was inspected.
 * Takeovers serialize on a guard file: without it, two processes that both
 * saw the same dead lock could each delete it, the second one deleting the
 * fresh lock the first had just taken. Returns false when it could not take
 * the guard; the caller then reads the lock again.
 */
function removeStaleLock(lock: string, inspected: string | null, staleMs: number): boolean {
  const guard = `${lock}.takeover`;
  let fd: number;
  try {
    fd = fs.openSync(guard, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > TAKEOVER_GUARD_STALE_MS) fs.unlinkSync(guard);
    } catch { /* gone or raced: the next attempt sees */ }
    return false;
  }
  try {
    fs.closeSync(fd);
    const current = readLockText(lock);
    if (current !== null && current === inspected && !lockHeld(lock, current, staleMs)) {
      try { fs.unlinkSync(lock); } catch { /* already gone */ }
    }
    return true;
  } finally {
    try { fs.unlinkSync(guard); } catch { /* already gone */ }
  }
}

/**
 * One run at a time per workflow: an exclusive lock file beside the state,
 * naming its process, the process's start time and an ownership token. Two
 * processes that both loaded the same pending step would otherwise both run
 * it. The release removes the lock only while it still carries this run's token.
 */
export function acquireRunLock(home: string, workflow: string, staleMs = 12 * 60 * 60 * 1000): () => void {
  fs.mkdirSync(stateDir(home), { recursive: true, mode: 0o700 });
  const lock = lockPath(home, workflow);
  const token = randomUUID();
  const started = lockHooks.processStart(process.pid);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), token, ...(started ? { started } : {}) }));
      fs.closeSync(fd);
      return () => {
        if (parseLockOwner(readLockText(lock))?.token !== token) return;
        try { fs.unlinkSync(lock); } catch { /* already gone */ }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const inspected = readLockText(lock);
      if (lockHeld(lock, inspected, staleMs)) throw busy(workflow);
      lockHooks.beforeTakeover?.();
      removeStaleLock(lock, inspected, staleMs);
    }
  }
  throw busy(workflow);
}

/**
 * `workflow reset`: forget the saved progress. It takes the run lock itself,
 * so it is refused while a live run holds it (that run would save its state
 * again), clears a dead run's lock the way a run does, and no run can start
 * while it deletes.
 */
export function resetWorkflow(home: string, workflow: string, staleMs = 12 * 60 * 60 * 1000): boolean {
  const release = acquireRunLock(home, workflow, staleMs);
  try {
    return resetState(home, workflow);
  } finally {
    release();
  }
}

/**
 * The parameters completed steps already used. Changing one would leave those
 * results stale, so the caller refuses it (start over with `workflow reset`).
 */
export function lockedParams(wf: Workflow, state: RunState): Set<string> {
  const locked = new Set<string>();
  for (const step of wf.steps) {
    if (state.steps[step.id]?.status !== 'done') continue;
    for (const token of step.argv ?? []) for (const m of token.matchAll(/\{([a-z0-9_]+)(?:\?|\.\.\.)?\}/g)) locked.add(m[1]);
  }
  return locked;
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export interface StepRunResult {
  ok: boolean;
  data?: unknown;
  error?: { code?: string; message?: string };
  exitCode: number;
}

/**
 * Runs one CLI command with --json. An act gets an idempotency key: the
 * child sends it with its write, so a retried act is the same request to
 * the server, never a second write. Injected in tests.
 */
export type StepRunner = (argv: string[], opts?: { idempotencyKey?: string }) => StepRunResult;

/** The env var a child action command reads its Idempotency-Key from (cli/src/actions/build.ts). */
export const IDEMPOTENCY_ENV = 'DELEGANCE_IDEMPOTENCY_KEY';

/** Feeds a file's bytes to the hash in chunks, so a large file never sits in memory whole. */
function hashFile(h: ReturnType<typeof createHash>, file: string): void {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * One act's idempotency key: the run, the step, its exact arguments and the
 * bytes of the files those arguments name (a `*_file` value, such as a claim
 * description or an answers file). The same act retried in the same run (a
 * second --confirm after a timeout) gets the same key; changed arguments or
 * an edited input file are a different request and a new key.
 */
export function actIdempotencyKey(state: RunState, step: WorkflowStep, argv: string[], values: Record<string, string> = {}): string {
  const h = createHash('sha256').update(argv.join('\u0000'));
  const used = new Set(argv);
  for (const [name, file] of Object.entries(values).sort(([a], [b]) => a.localeCompare(b))) {
    if (!name.endsWith('_file') || !used.has(file)) continue;
    h.update(`\u0000${name}\u0000`);
    try {
      if (fs.statSync(file).isFile()) hashFile(h, file);
      else h.update('not-a-file');
    } catch {
      h.update('unreadable');
    }
  }
  return `wf-${state.runId}-${step.id}-${h.digest('hex').slice(0, 16)}`;
}

/** The child's env: JSON output, and the act's idempotency key or none (never one inherited). */
export function stepEnv(env: NodeJS.ProcessEnv, idempotencyKey?: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, DELEGANCE_JSON: '1' };
  delete out[IDEMPOTENCY_ENV];
  if (idempotencyKey) out[IDEMPOTENCY_ENV] = idempotencyKey;
  return out;
}

/** The default runner: this same CLI as a child process, no shell. */
export function childRunner(entry: string = process.argv[1], env: NodeJS.ProcessEnv = process.env): StepRunner {
  return (argv, opts) => {
    const r = spawnSync(process.execPath, [entry, ...argv, '--json'], {
      env: stepEnv(env, opts?.idempotencyKey),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
      timeout: 15 * 60 * 1000,
    });
    const exitCode = r.status ?? 1;
    try {
      const doc = JSON.parse(r.stdout || '{}');
      if (doc.ok === true) return { ok: true, data: doc.data ?? null, exitCode };
      return { ok: false, error: { code: doc.error?.code, message: doc.error?.message }, exitCode };
    } catch {
      return { ok: false, error: { code: 'no_envelope', message: (r.stderr || '').trim().split('\n').slice(-1)[0] || `exit ${exitCode}` }, exitCode };
    }
  };
}

function continueHint(wf: Workflow, step: WorkflowStep, needs: string[]): string[] {
  if (needs.length) return ['delegance', 'workflow', 'run', wf.name, ...needs.flatMap((n) => ['--param', `${n}=<value>`])];
  if (step.kind === 'act') return ['delegance', 'workflow', 'run', wf.name, '--confirm', step.id];
  if (step.kind === 'manual') return ['delegance', 'workflow', 'run', wf.name, '--done', step.id];
  return ['delegance', 'workflow', 'run', wf.name];
}

/** The largest saved step result a report carries inline (JSON characters). */
export const REPORT_DATA_MAX_CHARS = 8000;

function report(wf: Workflow, state: RunState, nextIn: NextStep | null): RunReport {
  const values = { ...state.values, ...state.params };
  const next = nextIn && nextIn.command ? { ...nextIn, commandLine: shellLine(nextIn.command) } : nextIn;
  return {
    workflow: wf.name,
    title: wf.title,
    runId: state.runId,
    complete: next === null,
    steps: wf.steps.map((s) => {
      const rec = state.steps[s.id];
      const status: StepStatus = rec?.status ?? (s.skipUnless && !values[s.skipUnless] ? 'skipped' : 'pending');
      const out: RunReport['steps'][number] = { id: s.id, title: s.title, kind: s.kind, status };
      if (rec?.error) out.error = rec.error;
      if (rec?.status === 'done' && rec.data !== undefined && rec.data !== null) {
        // The questions start returned, the offers, the COI link: what the next step needs.
        const text = JSON.stringify(rec.data);
        if (text.length <= REPORT_DATA_MAX_CHARS) out.data = rec.data;
        else out.dataTruncated = `Too long to show here; run: delegance workflow status ${wf.name} --step ${s.id}`;
      }
      return out;
    }),
    next,
    values: state.values,
  };
}

/**
 * Advance the run as far as it can go without a person: read steps run,
 * then it stops at the first act, manual step or missing value. `confirm`
 * runs the next act step; `done` marks the next manual step done.
 */
export function advance(
  wf: Workflow,
  state: RunState,
  opts: {
    confirm?: string;
    done?: string;
    /** Values the act that `done` settles returned, supplied by the person (settleableNames). */
    settleValues?: Record<string, string>;
    runner: StepRunner;
    now?: () => string;
    dryRun?: boolean;
    persist?: () => void;
  },
): RunReport {
  const now = opts.now ?? (() => new Date().toISOString());
  const values = (): Record<string, string> => ({ ...state.values, ...state.params });
  let confirm = opts.confirm;
  let done = opts.done;

  for (const step of wf.steps) {
    const rec = state.steps[step.id];
    if (rec && (rec.status === 'done' || rec.status === 'skipped' || rec.status === 'unavailable')) continue;

    // Skipped for now, never recorded: supplying the value on a later run
    // brings the step back (a role change after the teammate joins).
    if (step.skipUnless && !values()[step.skipUnless]) continue;

    // An act whose end was never recorded: the person says whether it ran.
    // A failed act settles the same way when the person marks it done.
    const settlingFailed = rec?.status === 'failed' && step.kind === 'act' && done === step.id;
    if ((rec?.status === 'in_flight' || settlingFailed) && confirm !== step.id) {
      if (done === step.id) {
        // The act's result was never saved: a later step that needs a value
        // it returns gets it from the person, or it could never run.
        const settle = opts.settleValues ?? {};
        const needs = requiredProducedValues(wf, step).filter((n) => !state.values[n] && !settle[n]);
        if (needs.length) {
          // The person says a failed act ran: it now waits on its values, not a failure.
          if (rec?.status === 'failed') state.steps[step.id] = { ...rec, status: 'in_flight' };
          return report(wf, state, {
            step: step.id,
            title: step.title,
            kind: step.kind,
            needs,
            instruction: `Marking it done needs what it returned, which the interrupted run never saved: ${needs.join(', ')}. Find it with the read steps of this workflow (or the portal), then pass it with --param.`,
            continueWith: ['delegance', 'workflow', 'run', wf.name, '--done', step.id, ...needs.flatMap((n) => ['--param', `${n}=<value>`])],
          });
        }
        state.steps[step.id] = { status: 'done', at: now() };
        for (const name of Object.keys(step.produces ?? {})) if (settle[name]) state.values[name] = settle[name];
        done = undefined;
        continue;
      }
      return report(wf, state, {
        step: step.id,
        title: step.title,
        kind: step.kind,
        instruction: 'This step may already have run: the last run stopped before it recorded the result. Check it (the read steps of this workflow show it), then mark it done if it ran, or confirm it to run it again.',
        continueWith: ['delegance', 'workflow', 'run', wf.name, '--done', step.id],
      });
    }

    if (step.kind === 'manual') {
      if (done === step.id) {
        state.steps[step.id] = { status: 'done', at: now() };
        done = undefined;
        continue;
      }
      const next: NextStep = { step: step.id, title: step.title, kind: 'manual', instruction: step.instruction, continueWith: continueHint(wf, step, []) };
      return report(wf, state, next);
    }

    const { argv, missing } = resolveArgv(step.argv ?? [], values());
    if (missing.length) {
      return report(wf, state, { step: step.id, title: step.title, kind: step.kind, needs: missing, instruction: step.instruction, continueWith: continueHint(wf, step, missing) });
    }

    if (step.kind === 'act' && confirm !== step.id) {
      if (rec?.status === 'failed') {
        // The last try failed, possibly after its write landed: check first.
        return report(wf, state, {
          step: step.id,
          title: step.title,
          kind: 'act',
          command: ['delegance', ...argv],
          instruction: `The last try failed (${rec.error?.message ?? rec.error?.code ?? 'no answer'}), and it may still have gone through. Check it with the read steps or the portal. If it ran, mark it done; if it did not, run it again with --confirm ${step.id}.`,
          continueWith: ['delegance', 'workflow', 'run', wf.name, '--done', step.id],
        });
      }
      return report(wf, state, { step: step.id, title: step.title, kind: 'act', command: ['delegance', ...argv], continueWith: continueHint(wf, step, []) });
    }
    if (step.kind === 'act') confirm = undefined;

    if (opts.dryRun) {
      return report(wf, state, { step: step.id, title: step.title, kind: step.kind, command: ['delegance', ...argv], instruction: 'Runs by itself on the next "workflow run".', continueWith: continueHint(wf, step, []) });
    }
    if (step.kind === 'act') {
      // Saved before the child runs: an interrupted parent leaves this mark,
      // so the next run asks instead of repeating a claim, an invite or a payment.
      state.steps[step.id] = { status: 'in_flight', at: now() };
      opts.persist?.();
    }
    const r = step.kind === 'act' ? opts.runner(argv, { idempotencyKey: actIdempotencyKey(state, step, argv, values()) }) : opts.runner(argv);
    if (!r.ok && r.exitCode === EXIT_AUTH) {
      // The child refused for a missing key; this try did not run. Sign in,
      // run again. An earlier try's uncertain outcome stays on record: the
      // refusal says nothing about whether that one wrote.
      if (rec && (rec.status === 'failed' || rec.status === 'in_flight')) state.steps[step.id] = rec;
      else delete state.steps[step.id];
      return report(wf, state, {
        step: step.id,
        title: step.title,
        kind: step.kind,
        needsLogin: true,
        instruction: 'This step needs an API key. Sign in with "delegance login" (or set DELEGANCE_API_KEY), then run the workflow again.',
        continueWith: ['delegance', 'login'],
      });
    }
    if (r.ok) {
      state.steps[step.id] = { status: 'done', at: now(), data: r.data };
      Object.assign(state.values, producedValues(step, r.data));
      continue;
    }
    if (step.optional && step.kind === 'read') {
      state.steps[step.id] = { status: 'unavailable', at: now(), error: r.error };
      continue;
    }
    state.steps[step.id] = { status: 'failed', at: now(), error: r.error };
    const failedAct = step.kind === 'act'
      ? ` It may still have gone through (a timeout or a lost answer): check it with the read steps or the portal first. If it did, mark it done with "delegance workflow run ${wf.name} --done ${step.id}"; if not, run it again with --confirm ${step.id}.`
      : '';
    return report(wf, state, { step: step.id, title: step.title, kind: step.kind, command: ['delegance', ...argv], instruction: `It failed: ${r.error?.message ?? r.error?.code ?? 'see the command output'}.${failedAct || ' Fix it and run the workflow again.'}`, continueWith: continueHint(wf, step, []) });
  }

  if (confirm) throw new WorkflowError('not_next_step', `"${confirm}" is not the next step to confirm.`);
  if (done) throw new WorkflowError('not_next_step', `"${done}" is not the next manual step.`);
  return report(wf, state, null);
}

/** A failed step on the report, or null: the command exits nonzero on one. */
export function failedStep(r: RunReport): RunReport['steps'][number] | null {
  return r.steps.find((s) => s.status === 'failed') ?? null;
}

/**
 * The --confirm or --done target must be the step the run is waiting on.
 * Every read ahead of it must already have run in an earlier call, so the
 * person saw what the reads returned before anything acts. --done also
 * settles an act left in flight by an interrupted run.
 */
export function assertIsNext(wf: Workflow, state: RunState, target: string, kind: 'act' | 'manual'): void {
  const step = wf.steps.find((s) => s.id === target);
  if (!step) throw new WorkflowError('unknown_step', `No step "${target}" in ${wf.name}. Steps: ${wf.steps.map((s) => s.id).join(', ')}`);
  const settlesInFlight = kind === 'manual' && isUnsettledAct(step, state);
  if (step.kind !== kind && !settlesInFlight) throw new WorkflowError('wrong_step_kind', kind === 'act' ? `"${target}" is not a step to confirm; use --done for a manual step.` : `"${target}" is not a manual step; use --confirm for a step that acts.`);
  const vals = { ...state.values, ...state.params };
  const first = wf.steps.find((s) => {
    const st = state.steps[s.id]?.status;
    if (st === 'done' || st === 'skipped' || st === 'unavailable') return false;
    return !(s.skipUnless && !vals[s.skipUnless]);
  });
  if (first !== step) throw new WorkflowError('not_next_step', `"${target}" is not the next step. Run "delegance workflow run ${wf.name}" first and check what it shows.`);
}
