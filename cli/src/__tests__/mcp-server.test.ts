/**
 * The stdio MCP server: protocol basics, tiers on every tool, keyless quote
 * tools with no key, and servicing tools refusing without one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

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

import { handleRpc, serveStdio } from '../mcp/server';
import { currentAgent } from '../utils/agent-detect';
import { resetInstallIdCache } from '../utils/install-id';
import { loadKeylessQuote } from '../utils/keyless-quotes';

let home: string;
beforeEach(() => {
  key.value = undefined;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-mcp-'));
  vi.stubEnv('DELEGANCE_HOME', home);
  vi.stubEnv('DELEGANCE_AGENT', '');
  resetInstallIdCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('stdio MCP server', () => {
  it('initializes, and names the client as the agent for attribution', async () => {
    const res = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'Claude Code' } } });
    expect(res).toMatchObject({ result: { protocolVersion: '2025-06-18', serverInfo: { name: 'delegance' }, capabilities: { tools: {} } } });
    expect((res as any).result.instructions).toMatch(/no API key/);
    expect(currentAgent({})).toBe('claude-code');
  });

  it('lists every tool with its access tier', async () => {
    const res = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (res as any).result.tools as Array<{ name: string; _meta: Record<string, string> }>;
    expect(tools.find((t) => t.name === 'start_quote')?._meta['delegance/accessTier']).toBe('quote');
    expect(tools.find((t) => t.name === 'generate_coi')?._meta['delegance/accessTier']).toBe('servicing');
  });

  it('a servicing tool without a key answers api_key_required with the fix', async () => {
    // The keyless status probe: off, so the refusal does not say quotes are free.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: { enabled: false } }), { status: 200 })));
    const res = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'generate_coi', arguments: { policy_ids: ['p1'], holder: { name: 'GC' } } } });
    expect((res as any).result).toMatchObject({ isError: true, structuredContent: { error: { code: 'api_key_required', fix: 'npx -y @delegance/cli signup' } } });
  });

  it('start_quote runs keyless, keeps the token on this machine, and returns only the quote id', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ data: { status: 'collecting', quoteId: '22222222-2222-4222-8222-222222222222', quoteToken: 'tok-9', questions: [], bindable: false } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    const res = await handleRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'start_quote', arguments: { coverages: ['gl'], business: { name: 'Acme', address: { street: '1', city: 'Austin', state: 'TX', zip: '78701' } } } },
    });
    const sc = (res as any).result.structuredContent;
    expect(sc).toMatchObject({ quoteId: '22222222-2222-4222-8222-222222222222', bindable: false });
    expect(sc.quoteToken).toBeUndefined();
    expect(loadKeylessQuote('22222222-2222-4222-8222-222222222222')?.quoteToken).toBe('tok-9');
    expect(((fetchSpy.mock.calls[0] as unknown[])[1] as RequestInit).headers).toMatchObject({ 'X-Delegance-Install-Id': expect.stringMatching(/^dlgi_/) });
  });

  it('answers malformed input on stdio and keeps serving', async () => {
    const { PassThrough } = await import('stream');
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    output.on('data', (c) => { out += String(c); });
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const done = serveStdio(input, output);
    input.write('null\n');
    input.write('{not json\n');
    input.write('{"jsonrpc":"2.0","id":9,"method":"ping"}\n');
    input.end();
    await done;
    await new Promise((r) => setTimeout(r, 20));
    errSpy.mockRestore();
    const lines = out.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ error: { code: -32600, message: 'Invalid Request' } }),
      expect.objectContaining({ error: { code: -32700, message: 'Parse error' } }),
      expect.objectContaining({ id: 9, result: {} }),
    ]));
  });

  it('answers an unknown method with -32601 and ignores notifications', async () => {
    expect(await handleRpc({ jsonrpc: '2.0', id: 5, method: 'resources/list' })).toMatchObject({ error: { code: -32601 } });
    expect(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
  });
});

describe('workflow_run parameters', () => {
  it('passes JSON objects as JSON and lists as comma lists, never "[object Object]"', async () => {
    const { workflowParamPairs } = await import('../mcp/tools');
    const pairs = workflowParamPairs({
      change: 'add_location',
      details: { location_address: '1 Main St, Austin, TX' },
      required_limits: { each_occurrence: 1000000 },
      policies: ['pol_1', 'pol_2'],
      days: 90,
      skip: null,
    });
    expect(pairs).toEqual([
      'change=add_location',
      'details={"location_address":"1 Main St, Austin, TX"}',
      'required_limits={"each_occurrence":1000000}',
      'policies=pol_1,pol_2',
      'days=90',
    ]);
    expect(pairs.join(' ')).not.toMatch(/object Object/);
  });
});
