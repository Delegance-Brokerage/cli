/**
 * The --json envelope and the exit codes: the contract an agent codes against.
 *
 * With --json (or DELEGANCE_JSON=1) a command prints exactly ONE JSON document
 * on stdout and everything meant for a person goes to stderr:
 *
 *   { "ok": true,  "schema": "delegance.cli.v1", "command": "quote start", "data": { ... } }
 *   { "ok": false, "schema": "delegance.cli.v1", "command": "coi generate",
 *     "error": { "code": "api_key_required", "message": "...", "hint": "...",
 *                "missing": ["--holder-name"], "fix": "delegance signup",
 *                "traceId": "...", "retryAfter": 60, "details": { ... } },
 *     "exitCode": 3 }
 *
 * `data` is the command's own payload. A command with nothing to return sends
 * `data: null` plus `messages`, the lines it would have printed.
 */

export const ENVELOPE_SCHEMA = 'delegance.cli.v1';

/** Exit codes. 0 ok; everything else names the class of failure. */
export const EXIT = {
  ok: 0,
  /** An API or command failure with no more specific class. */
  error: 1,
  /** Bad or missing input: a flag, an argument, a file. Fix the call and retry. */
  usage: 2,
  /** No credential, or not enough: run the `fix` command (usually `delegance signup`). */
  auth: 3,
  /** A rate limit or keyless cap. Wait `retryAfter` seconds or get a key. */
  rateLimited: 4,
  /** The thing named does not exist (or is not yours). */
  notFound: 5,
  /** The service or feature is off or down. Retrying later may help. */
  unavailable: 6,
  /** Ctrl+C. */
  interrupted: 130,
} as const;

export const EXIT_CODE_DOCS: ReadonlyArray<[number, string, string]> = [
  [0, 'ok', 'success'],
  [1, 'error', 'API or command failure; read error.code'],
  [2, 'usage', 'bad or missing input; error.missing names the flags'],
  [3, 'auth', 'no or insufficient credential; run error.fix'],
  [4, 'rate_limited', 'rate limit or keyless cap; wait error.retryAfter or get a key'],
  [5, 'not_found', 'no such id, or not yours'],
  [6, 'unavailable', 'feature off or service down; retry later'],
  [130, 'interrupted', 'Ctrl+C'],
];

export interface CliErrorInfo {
  code: string;
  message: string;
  hint?: string;
  /** Flags the command still needs. */
  missing?: string[];
  /** The one command that fixes this, when there is one. */
  fix?: string;
  traceId?: string;
  retryAfter?: number;
  details?: Record<string, unknown>;
  exitCode: number;
}

interface State {
  json: boolean;
  command: string | null;
  emitted: boolean;
  error: CliErrorInfo | null;
  /** True when the recorded error came from a specific source, not a bare error line. */
  specific: boolean;
  messages: string[];
  /** Things the caller should know although the command worked, e.g. a saved key the server refused. */
  notices: string[];
}

const state: State = { json: false, command: null, emitted: false, error: null, specific: false, messages: [], notices: [] };

/** True when --json or DELEGANCE_JSON=1 asked for the envelope. */
export function wantsJson(flag: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  return flag === true || env.DELEGANCE_JSON === '1' || env.DELEGANCE_JSON === 'true';
}

export function beginCommand(command: string, json: boolean): void {
  state.json = json;
  state.command = command;
  state.emitted = false;
  state.error = null;
  state.specific = false;
  state.messages = [];
  state.notices = [];
}

export function isJsonMode(): boolean {
  return state.json;
}

export function currentCommand(): string | null {
  return state.command;
}

/** A human line, kept for a command that ends without data. */
export function noteMessage(line: string): void {
  if (state.json) state.messages.push(line);
}

/** A line the envelope carries as `notices` on success and failure alike. */
export function noteNotice(line: string): void {
  if (state.json && !state.notices.includes(line)) state.notices.push(line);
}

function withNotices(doc: Record<string, unknown>): Record<string, unknown> {
  return state.notices.length ? { ...doc, notices: [...state.notices] } : doc;
}

/**
 * Record why the command failed. A specific record (failWith, failCli) beats
 * a bare `error()` line; the first specific one wins.
 */
export function recordError(info: CliErrorInfo, specific = true): void {
  if (!state.json) return;
  if (state.error && state.specific) return;
  if (state.error && !specific) {
    // Keep the first bare line as the message, gather later ones as hints.
    state.error.hint = state.error.hint ? `${state.error.hint} ${info.message}` : info.message;
    return;
  }
  state.error = info;
  state.specific = specific;
}

export function okEnvelope(command: string | null, data: unknown): Record<string, unknown> {
  return { ok: true, schema: ENVELOPE_SCHEMA, command, data };
}

export function errorEnvelope(command: string | null, error: CliErrorInfo): Record<string, unknown> {
  const { exitCode, ...rest } = error;
  const clean = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)));
  return { ok: false, schema: ENVELOPE_SCHEMA, command, error: clean, exitCode };
}

function write(doc: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
}

/**
 * DELEGANCE_JSON_ENVELOPE=0 prints the bare pre-0.4.0 payload instead, for one
 * release, so a script written against 0.3.x keeps parsing (CHANGELOG 0.4.0).
 */
function legacyJson(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DELEGANCE_JSON_ENVELOPE === '0';
}

/** Print the success envelope once. A second call in the same command is ignored. */
export function emitOk(data: unknown): void {
  if (state.emitted) return;
  state.emitted = true;
  if (legacyJson()) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  write(withNotices(okEnvelope(state.command, data)));
}

/**
 * Close the envelope as the process ends: an error envelope for a non-zero
 * exit (or a recorded error), else a data-less success envelope. A no-op
 * outside --json and after a document was already printed.
 */
export function finalizeEnvelope(exitCode: number): void {
  if (!state.json || state.emitted || legacyJson()) return;
  state.emitted = true;
  if (exitCode !== 0 || state.error) {
    const err = state.error ?? { code: 'error', message: 'The command failed.', exitCode };
    write(withNotices(errorEnvelope(state.command, { ...err, exitCode: exitCode !== 0 ? exitCode : err.exitCode })));
    return;
  }
  write(withNotices({ ...okEnvelope(state.command, null), ...(state.messages.length ? { messages: state.messages } : {}) }));
}

/** Record the error, then exit with its code. The exit hook prints the envelope. */
export function failCli(info: CliErrorInfo): never {
  recordError(info, true);
  process.exit(info.exitCode);
}

/** Test seam. */
export function resetEnvelopeState(): void {
  beginCommand('', false);
  state.command = null;
}
