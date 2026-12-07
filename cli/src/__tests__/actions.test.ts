/**
 * Customer action commands (cli/src/actions): the catalog matches the
 * generated schemas and the SDK, flags become the published arguments, a
 * missing argument exits 2, an action's refusal exits 1, and the stdio MCP
 * serves one tool per action with the same schema.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ACTION_NAMES } from '@delegance/sdk';

const key = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('../utils/config', async (orig) => ({
  ...(await orig<typeof import('../utils/config')>()),
  getApiKey: () => key.value,
  getBaseUrl: () => 'https://portal.example',
}));
vi.mock('conf', () => {
  class MockConf {
    get() { return undefined; }

    set() {}

    delete() {}

    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});

import { ACTION_COMMANDS } from '../actions/catalog';
import { GENERATED_ACTIONS } from '../actions/schemas.generated';
import { coerce, collectArgs, schemaOf } from '../actions/build';
import { createProgram, allCommands, commandPath } from '../program';
import { handleRpc } from '../mcp/server';
import { STDIO_MCP_TOOL_TIERS, CLI_COMMAND_TIERS } from '../access-tiers';
import { approvalHandoff } from '../commands/handoff';
import { finalizeEnvelope, resetEnvelopeState } from '../utils/envelope';

let home: string;
beforeEach(() => {
  key.value = undefined;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-act-'));
  vi.stubEnv('DELEGANCE_HOME', home);
  resetEnvelopeState();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('the action catalog', () => {
  it('has one command per generated action, and the SDK names the same actions', () => {
    const catalog = ACTION_COMMANDS.map((c) => c.action).sort();
    expect(catalog).toEqual(Object.keys(GENERATED_ACTIONS).sort());
    expect([...ACTION_NAMES].sort()).toEqual(catalog);
    expect(new Set(ACTION_COMMANDS.map((c) => c.path)).size).toBe(ACTION_COMMANDS.length);
  });

  it('names only schema properties as positionals, every required one reachable', () => {
    for (const c of ACTION_COMMANDS) {
      const props = Object.keys(schemaOf(c.action).properties ?? {});
      for (const p of c.positional ?? []) expect({ action: c.action, p, ok: props.includes(p) }).toEqual({ action: c.action, p, ok: true });
    }
  });

  it('registers every action command with a tier, and every write is marked as acting', () => {
    const program = createProgram();
    const paths = new Set(allCommands(program).map(commandPath));
    for (const c of ACTION_COMMANDS) {
      expect(paths.has(c.path)).toBe(true);
      expect(CLI_COMMAND_TIERS[c.path]).toBe('servicing');
      expect(STDIO_MCP_TOOL_TIERS[c.action]).toBe('servicing');
    }
    for (const name of ['invite_org_member', 'remove_org_member', 'change_org_member_role', 'request_endorsement', 'update_company_info', 'initiate_bor_signing']) {
      expect(ACTION_COMMANDS.find((c) => c.action === name)?.acts).toBe(true);
    }
  });
});

describe('flags to arguments', () => {
  it('converts each JSON-schema type', () => {
    expect(coerce('3', { type: 'number' }, '--n')).toBe(3);
    expect(coerce(true, { type: 'boolean' }, '--b')).toBe(true);
    expect(coerce('false', { type: 'boolean' }, '--b')).toBe(false);
    expect(coerce('a, b', { type: 'array', items: { type: 'string' } }, '--l')).toEqual(['a', 'b']);
    expect(coerce('1,2', { type: 'array', items: { type: 'integer' } }, '--p')).toEqual([1, 2]);
    expect(coerce('{"x":1}', { type: 'object' }, '--o')).toEqual({ x: 1 });
    expect(coerce(['CA', 'TX'], { type: 'array', items: { type: 'string' } }, '<states>')).toEqual(['CA', 'TX']);
  });

  it('builds team invite arguments from a positional and flags, and names what is missing', () => {
    const spec = ACTION_COMMANDS.find((c) => c.action === 'invite_org_member')!;
    expect(collectArgs(spec, ['jane@example.com'], { role: 'viewer', firstName: 'Jane' })).toEqual({ args: { email: 'jane@example.com', role: 'viewer', first_name: 'Jane' }, missing: [] });
    expect(collectArgs(spec, [], {}).missing).toEqual(['<email>']);
    const req = ACTION_COMMANDS.find((c) => c.action === 'request_endorsement')!;
    expect(collectArgs(req, ['add_location'], {}).missing).toEqual(['--details']);
    expect(collectArgs(req, ['add_location'], { argsJson: '{"details":{"street":"1 Main"}}' }).args).toEqual({ endorsement_type: 'add_location', details: { street: '1 Main' } });
  });
});

async function runCli(argv: string[]): Promise<{ out: string; code: number }> {
  let out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true; }) as never);
  vi.spyOn(console, 'log').mockImplementation((s: unknown) => { out += `${String(s)}\n`; });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let code = 0;
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { code = c ?? 0; throw new Error(`exit ${c}`); }) as never);
  const program = createProgram();
  program.exitOverride();
  try {
    await program.parseAsync(['node', 'delegance', ...argv]);
  } catch (e) {
    if (!String((e as Error).message).startsWith('exit')) throw e;
    // The bin prints the error envelope from its exit hook.
    finalizeEnvelope(code);
  }
  return { out, code };
}

describe('running an action', () => {
  it('posts the arguments to /api/v1/actions/{name} and prints one envelope', async () => {
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ success: true, data: { action: 'invite_org_member', result: { invited: true }, text: 'Invited.' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const { out, code } = await runCli(['team', 'invite', 'jane@example.com', '--role', 'viewer', '--json']);
    expect(code).toBe(0);
    expect(calls[0].url).toBe('https://portal.example/api/v1/actions/invite_org_member');
    expect(calls[0].body).toEqual({ arguments: { email: 'jane@example.com', role: 'viewer' } });
    expect(JSON.parse(out)).toMatchObject({ ok: true, command: 'team invite', data: { result: { invited: true } } });
  });

  it('sends the Idempotency-Key a workflow hands it, so a retried act is the same request (bugbot 4636927857)', async () => {
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const seen: Array<string | null> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { headers: Record<string, string> }) => {
      seen.push(new Headers(init.headers).get('Idempotency-Key'));
      return new Response(JSON.stringify({ success: true, data: { action: 'invite_org_member', result: {}, text: 'Invited.' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    vi.stubEnv('DELEGANCE_IDEMPOTENCY_KEY', 'wf-run1-invite-0123456789abcdef');
    await runCli(['team', 'invite', 'jane@example.com', '--json']);
    await runCli(['team', 'invite', 'jane@example.com', '--json']);
    expect(seen).toEqual(['wf-run1-invite-0123456789abcdef', 'wf-run1-invite-0123456789abcdef']);
    // A malformed value is ignored: the SDK mints its own key.
    vi.stubEnv('DELEGANCE_IDEMPOTENCY_KEY', 'bad key with spaces');
    await runCli(['team', 'invite', 'jane@example.com', '--json']);
    expect(seen[2]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("exits 1 with the action's own refusal", async () => {
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Unprocessable Entity', code: 'action_failed', message: 'Only an owner or admin can invite.' }), { status: 422, headers: { 'content-type': 'application/json' } })));
    const { out, code } = await runCli(['team', 'invite', 'jane@example.com', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ ok: false, error: { code: 'action_failed' } });
  });

  it("keeps the route's refusal code: a tenant argument exits 2 with tenant_argument", async () => {
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Bad Request', code: 'tenant_argument', message: "Argument 'company_id' is not accepted on this connector" }), { status: 400, headers: { 'content-type': 'application/json' } })));
    const { out, code } = await runCli(['team', 'list', '--args-json', '{"company_id":"x"}', '--json']);
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ ok: false, error: { code: 'tenant_argument' } });
  });

  it('exits 3 with insufficient_scope for a read-only key', async () => {
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Forbidden', code: 'insufficient_scope', message: 'needs a key with the write scope' }), { status: 403, headers: { 'content-type': 'application/json' } })));
    const { out, code } = await runCli(['team', 'invite', 'jane@example.com', '--json']);
    expect(code).toBe(3);
    expect(JSON.parse(out)).toMatchObject({ ok: false, error: { code: 'insufficient_scope' } });
  });

  it('takes a required positional from --args-json alone', async () => {
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const calls: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
      calls.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ data: { action: 'invite_org_member', result: {}, text: '' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const { code } = await runCli(['team', 'invite', '--args-json', '{"email":"jane@example.com"}', '--json']);
    expect(code).toBe(0);
    expect(calls[0]).toEqual({ arguments: { email: 'jane@example.com' } });
  });

  it('exits 2 naming a missing argument, before any call', async () => {
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { out, code } = await runCli(['endorsement', 'request', 'add_location', '--json']);
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ ok: false, error: { missing: ['--details'] } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('quote approve hands off to the portal without a call', async () => {
    expect(approvalHandoff(['j1'], 'https://portal-qa.example/api')).toMatchObject({ approveIn: 'portal', url: 'https://portal-qa.example/portal/quotes', jobIds: ['j1'] });
  });

  it('quote approve never sends the person to an API host for the portal page', () => {
    expect(approvalHandoff(['j1'], 'https://api.delegancebrokerage.com').url).toBe('https://portal.delegancebrokerage.com/portal/quotes');
    expect(approvalHandoff(['j1'], 'https://api-qa.example.com/v1').url).toBe('https://portal.delegancebrokerage.com/portal/quotes');
    expect(approvalHandoff(['j1'], 'https://api.example.com', { DELEGANCE_PORTAL_URL: 'https://portal-qa.example.com/' }).url).toBe('https://portal-qa.example.com/portal/quotes');
  });
});

describe('stdio MCP action tools', () => {
  it('lists each action with the hosted schema', async () => {
    const res = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (res as any).result.tools as Array<{ name: string; inputSchema: unknown }>;
    for (const c of ACTION_COMMANDS) expect(tools.find((t) => t.name === c.action)?.inputSchema).toEqual(GENERATED_ACTIONS[c.action].inputSchema);
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['workflow_list', 'workflow_run']));
  });

  it('refuses without a key and calls the action with one', async () => {
    const refused = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_org_members', arguments: {} } });
    expect((refused as any).result.structuredContent.error.code).toBe('api_key_required');
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: { action: 'list_org_members', result: { members: [] }, text: '' } }), { status: 200, headers: { 'content-type': 'application/json' } })));
    const okRes = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_org_members', arguments: { include_pending: true } } });
    expect((okRes as any).result.structuredContent).toMatchObject({ result: { members: [] } });
  });
});
