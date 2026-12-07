/**
 * Builds one CLI command per customer action (catalog.ts) from the action's
 * published argument schema (schemas.generated.ts). Every schema property is
 * a flag; the catalog names the ones taken as positional arguments.
 *
 *   string           --name <value>
 *   number, integer  --name <n>
 *   boolean          --name [true|false]   (bare flag = true)
 *   string[]/int[]   --name <a,b,c>
 *   object, other    --name <json>         (JSON text, @file, or - for stdin)
 *   whole object     --args-json <json>    (flags win over it)
 *
 * A missing required argument exits 2 naming its flags. The command calls
 * POST /api/v1/actions/{action} through the SDK and prints the --json
 * envelope (data: { action, result, text }) or, for a person, the summary and
 * the result.
 */
import * as fs from 'fs';
import { Command, Option } from 'commander';
import { DeleganceError } from '@delegance/sdk';
import { GENERATED_ACTIONS } from './schemas.generated';
import { ACTION_COMMANDS, type ActionCommand } from './catalog';
import { classifyError, getClient, failWith, failUsage } from '../utils/client';
import { EXIT, isJsonMode, recordError } from '../utils/envelope';
import { error, info, json, line } from '../utils/output';

type JsonSchema = {
  type?: string | string[];
  enum?: unknown[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  description?: string;
  anyOf?: JsonSchema[];
};

/** Group descriptions for groups this file creates. */
export const ACTION_GROUP_DESCRIPTIONS: Readonly<Record<string, string>> = {
  coverage: 'Questions about your coverage: search, exclusions, terms, recommendations, costs',
  compliance: 'Required coverages and the workers\' comp market by state',
  legal: 'Search official statutes, regulations and guidance',
  endorsement: 'Policy changes: request, list, status (Delegance staff send them to the carrier)',
  renewal: 'What renews, and the proposals prepared for you',
  bor: 'Broker of record: status and signing',
  team: 'Teammates and their roles in your company',
  acord: 'ACORD form data on file',
  meeting: 'Book time with your broker',
  'coi check': 'Saved certificate requirement checks',
};

export const kebab = (s: string): string => s.replace(/_/g, '-');

function typeOf(s: JsonSchema | undefined): string {
  if (!s) return 'string';
  if (Array.isArray(s.type)) return s.type.find((t) => t !== 'null') ?? 'string';
  if (s.type) return s.type;
  if (s.anyOf) return typeOf(s.anyOf.find((x) => x.type !== 'null'));
  return 'string';
}

export function schemaOf(action: string): JsonSchema {
  const g = GENERATED_ACTIONS[action];
  if (!g) throw new Error(`no generated schema for ${action}`);
  return g.inputSchema as JsonSchema;
}

function readJsonText(raw: string, flag: string): unknown {
  let text = raw;
  if (raw === '-') text = fs.readFileSync(0, 'utf8');
  else if (raw.startsWith('@')) {
    try {
      text = fs.readFileSync(raw.slice(1), 'utf8');
    } catch (e) {
      failUsage(`Could not read ${raw.slice(1)} for ${flag}: ${(e as Error).message}`, [flag]);
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    return failUsage(`${flag} must be JSON (or @file, or - for stdin)`, [flag]);
  }
}

/** Convert one raw CLI value to the schema's type, or exit 2 naming the flag. */
export function coerce(raw: unknown, schema: JsonSchema | undefined, flag: string): unknown {
  const t = typeOf(schema);
  if (raw === undefined) return undefined;
  if (t === 'boolean') {
    if (raw === true || raw === 'true') return true;
    if (raw === false || raw === 'false') return false;
    return failUsage(`${flag} takes true or false, got "${String(raw)}"`, [flag]);
  }
  if (t === 'number' || t === 'integer') {
    const n = Number(raw);
    if (!Number.isFinite(n) || (t === 'integer' && !Number.isInteger(n))) return failUsage(`${flag} must be a ${t}, got "${String(raw)}"`, [flag]);
    return n;
  }
  if (t === 'array') {
    const items = schema?.items;
    const it = typeOf(items);
    if (Array.isArray(raw)) return raw.flatMap((r) => coerce(r, schema, flag) as unknown[]);
    const s = String(raw);
    if (it === 'object' || it === 'array' || s.trim().startsWith('[')) {
      const v = readJsonText(s, flag);
      if (!Array.isArray(v)) return failUsage(`${flag} must be a JSON array`, [flag]);
      return v;
    }
    const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
    return parts.map((p) => coerce(p, items, flag));
  }
  if (t === 'object') {
    const v = readJsonText(String(raw), flag);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return failUsage(`${flag} must be a JSON object`, [flag]);
    return v;
  }
  const s = String(raw);
  if (schema?.enum && !schema.enum.includes(s)) return failUsage(`${flag} must be one of ${schema.enum.join(', ')}`, [flag]);
  return s;
}

function optionFor(name: string, prop: JsonSchema): Option {
  const t = typeOf(prop);
  const flag = `--${kebab(name)}`;
  const desc = [prop.description, prop.enum ? `One of: ${prop.enum.join(', ')}` : '', t === 'array' && typeOf(prop.items) !== 'object' ? 'Comma separated' : '', t === 'object' || (t === 'array' && typeOf(prop.items) === 'object') ? 'JSON, @file or -' : '']
    .filter(Boolean).join('. ');
  const opt = t === 'boolean' ? new Option(`${flag} [true|false]`, desc) : new Option(`${flag} <${t === 'object' ? 'json' : 'value'}>`, desc);
  return opt;
}

/**
 * The arguments object for one call: --args-json first, then the flags, then
 * the positionals. Returns the flags still missing for required properties.
 */
export function collectArgs(
  spec: ActionCommand,
  positionals: unknown[],
  opts: Record<string, unknown>,
): { args: Record<string, unknown>; missing: string[] } {
  const schema = schemaOf(spec.action);
  const props = schema.properties ?? {};
  const args: Record<string, unknown> = {};
  if (typeof opts.argsJson === 'string') {
    const base = readJsonText(opts.argsJson, '--args-json');
    if (!base || typeof base !== 'object' || Array.isArray(base)) failUsage('--args-json must be a JSON object', ['--args-json']);
    Object.assign(args, base as Record<string, unknown>);
  }
  for (const [name, prop] of Object.entries(props)) {
    const key = camel(kebab(name));
    if (opts[key] !== undefined) args[name] = coerce(opts[key], prop, `--${kebab(name)}`);
  }
  (spec.positional ?? []).forEach((name, i) => {
    const v = positionals[i];
    if (v === undefined || (Array.isArray(v) && v.length === 0)) return;
    args[name] = coerce(v, props[name], `<${kebab(name)}>`);
  });
  const missing = (schema.required ?? []).filter((r) => args[r] === undefined).map((r) => ((spec.positional ?? []).includes(r) ? `<${kebab(r)}>` : `--${kebab(r)}`));
  return { args, missing };
}

function camel(s: string): string {
  return s.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** Print an action's result for a person, or the envelope for --json. */
export function printActionResult(r: { action: string; result: unknown; text: string }): void {
  if (isJsonMode()) {
    json(r);
    return;
  }
  if (r.text) line(r.text);
  if (r.result !== null && r.result !== undefined) console.log(JSON.stringify(r.result, null, 2));
}

/**
 * The Idempotency-Key a workflow hands this command for its act
 * (cli/src/workflows/engine.ts, IDEMPOTENCY_ENV): a retried act then sends
 * the same key, so the server's ledger answers it instead of writing twice.
 * A malformed value is ignored and the SDK mints a key of its own.
 */
export function workflowIdempotencyKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env.DELEGANCE_IDEMPOTENCY_KEY;
  return v && /^[A-Za-z0-9._:-]{8,128}$/.test(v) ? v : undefined;
}

/** Run one action and print it; an action's own refusal exits 1 with its reason. */
export async function runAction(spec: ActionCommand, args: Record<string, unknown>): Promise<void> {
  try {
    const idempotencyKey = workflowIdempotencyKey();
    const r = await getClient().actions.run(spec.action, args, idempotencyKey ? { idempotencyKey } : {});
    printActionResult(r);
  } catch (err) {
    if (err instanceof DeleganceError && (err.code === 'action_failed' || err.reason === 'action_failed')) {
      recordError({ code: 'action_failed', message: err.message, ...(err.traceId ? { traceId: err.traceId } : {}), exitCode: EXIT.error });
      error(`${spec.path} did not complete`, err.message);
      process.exit(EXIT.error);
    }
    // The actions route names every refusal (tenant_argument,
    // insufficient_scope, user_bound_key_required, action_not_available...);
    // keep that code in the envelope, with the exit class of its status.
    const serverCode = err instanceof DeleganceError ? (typeof err.code === 'string' ? err.code : typeof err.reason === 'string' ? err.reason : undefined) : undefined;
    if (err instanceof DeleganceError && serverCode && ((err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 401 && err.statusCode !== 429) || err.statusCode === 503)) {
      const cls = classifyError(err);
      recordError({ ...cls, code: serverCode, message: `${spec.path} failed: ${err.message}` });
      error(`${spec.path} failed`, err.message);
      process.exit(cls.exitCode);
    }
    failWith(`${spec.path} failed`, err);
  }
}

function leafFor(spec: ActionCommand): Command {
  const segs = spec.path.split(' ');
  const schema = schemaOf(spec.action);
  const props = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const cmd = new Command(segs[segs.length - 1]);
  for (const p of spec.positional ?? []) {
    const variadic = typeOf(props[p]) === 'array' ? '...' : '';
    // Optional to commander even when the schema requires it: --args-json may
    // carry it, and collectArgs names whatever is still missing (exit 2).
    cmd.argument(`[${kebab(p)}${variadic}]`, `${required.has(p) ? '(required, or in --args-json) ' : ''}${props[p]?.description ?? ''}`);
  }
  for (const [name, prop] of Object.entries(props)) {
    if ((spec.positional ?? []).includes(name)) continue;
    cmd.addOption(optionFor(name, prop));
  }
  cmd.addOption(new Option('--args-json <json>', 'All arguments as one JSON object (or @file, or - for stdin); flags win'));
  cmd.description(spec.summary ?? GENERATED_ACTIONS[spec.action]?.title ?? spec.action);
  cmd.addHelpText('after', `\nAPI: POST /api/v1/actions/${spec.action}   MCP tool: ${spec.action}${spec.acts ? '\nThis changes something. Anything for a carrier goes to Delegance staff, who send it.' : ''}`);
  cmd.action(async (...params: unknown[]) => {
    const command = params[params.length - 1] as Command;
    const opts = command.opts();
    const positionals = params.slice(0, (spec.positional ?? []).length);
    const { args, missing } = collectArgs(spec, positionals, opts);
    if (missing.length) failUsage(`Missing ${missing.join(', ')}`, missing, `See: delegance ${spec.path} --help`);
    await runAction(spec, args);
  });
  return cmd;
}

/** Find a direct subcommand by name or alias. */
function child(parent: Command, name: string): Command | undefined {
  return parent.commands.find((c) => c.name() === name || c.aliases().includes(name));
}

/**
 * Add every action command to the program, creating any missing group.
 * Existing groups (company, doc, coi, quote, billing, bond) gain subcommands.
 */
export function attachActionCommands(program: Command): void {
  for (const spec of ACTION_COMMANDS) {
    const segs = spec.path.split(' ');
    let parent = program;
    for (let i = 0; i < segs.length - 1; i += 1) {
      const existing = child(parent, segs[i]);
      if (existing) {
        parent = existing;
        continue;
      }
      const groupPath = segs.slice(0, i + 1).join(' ');
      const group = new Command(segs[i]).description(ACTION_GROUP_DESCRIPTIONS[groupPath] ?? segs[i]);
      parent.addCommand(group);
      parent = group;
    }
    const leafName = segs[segs.length - 1];
    if (child(parent, leafName)) throw new Error(`action command collides with an existing command: ${spec.path}`);
    parent.addCommand(leafFor(spec));
  }
}

/** `delegance actions`: every action, its command and whether it changes anything. */
export function createActionsCommand(): Command {
  return new Command('actions')
    .description('List every customer action: its command, API action and MCP tool')
    .action(() => {
      const rows = ACTION_COMMANDS.map((c) => ({ command: `delegance ${c.path}`, action: c.action, changes: Boolean(c.acts), summary: c.summary ?? GENERATED_ACTIONS[c.action]?.title ?? '' }));
      if (isJsonMode()) {
        json({ actions: rows });
        return;
      }
      for (const r of rows) info(`${r.command.padEnd(36)} ${r.summary}`);
    });
}
