/**
 * Capability parity, CLI half: `delegance check --json` and the stdio MCP
 * tool `check_capability` send the same request body and return the server's
 * answer unchanged. The answers are the ones the server parity test pins
 * (lib/capability-catalog/__tests__/parity.test.ts writes
 * fixtures/capability-parity.json from the real check route).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

vi.mock('conf', () => {
  class MockConf {
    private store: Record<string, unknown> = { baseUrl: 'https://portal.example' };

    get(k: string) { return this.store[k]; }

    set(k: string, v: unknown) { this.store[k] = v; }

    delete(k: string) { delete this.store[k]; }

    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});

vi.mock('../utils/config', async (orig) => ({
  ...(await orig<typeof import('../utils/config')>()),
  getApiKey: () => undefined,
  getBaseUrl: () => 'https://portal.example',
  migrateLegacyConfigKey: () => 'none',
}));

import { createProgram } from '../program';
import { STDIO_TOOLS } from '../mcp/tools';
import { finalizeEnvelope, resetEnvelopeState } from '../utils/envelope';

interface Golden { query: Record<string, unknown>; answer: Record<string, unknown> }
const GOLDEN: Golden[] = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'capability-parity.json'), 'utf8'));

const sent: unknown[] = [];

/** Key order is not part of a body. */
const canonical = (o: Record<string, unknown>) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));

function serve(off = false) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body?: string }) => {
    if (off) return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
    expect(url).toBe('https://portal.example/api/v1/keyless/capabilities/check');
    const body = JSON.parse(init.body ?? '{}');
    sent.push(body);
    const hit = GOLDEN.find((g) => canonical(g.query) === canonical(body));
    if (!hit) return new Response(JSON.stringify({ error: 'Bad Request', message: 'no golden for body' }), { status: 400 });
    return new Response(JSON.stringify({ data: hit.answer, traceId: 't' }), { status: 200 });
  }));
}

async function cli(...argv: string[]): Promise<{ stdout: string; code: number }> {
  let stdout = '';
  let code = 0;
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { stdout += String(s); return true; }) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { stdout += `${a.join(' ')}\n`; });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
    code = c ?? 0;
    finalizeEnvelope(code);
    throw new Error(`exit:${c}`);
  }) as never);
  try {
    await createProgram().parseAsync(['node', 'delegance', ...argv]);
  } catch (e) {
    if (!/^exit:/.test((e as Error).message)) throw e;
  }
  return { stdout, code };
}

function flags(q: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(q)) out.push(`--${k}`, String(v));
  return out;
}

describe('capability parity: CLI and stdio MCP', () => {
  beforeEach(() => {
    sent.length = 0;
    resetEnvelopeState();
    process.env.DELEGANCE_INSTALL_ID = `dlgi_${'b'.repeat(32)}`;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete process.env.DELEGANCE_INSTALL_ID;
  });

  it.each(GOLDEN.map((g) => [JSON.stringify(g.query), g] as const))('%s', async (_name, g) => {
    serve();
    const tool = STDIO_TOOLS.find((t) => t.name === 'check_capability');
    const viaTool = await tool!.run(g.query);
    expect(viaTool.isError).toBeFalsy();
    expect(viaTool.structuredContent).toEqual(g.answer);

    resetEnvelopeState();
    const { stdout, code } = await cli('check', ...flags(g.query), '--json');
    expect(code).toBe(0);
    const envelope = JSON.parse(stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.data).toEqual(g.answer);
    // Both surfaces sent the body the server answered.
    expect(sent).toEqual([g.query, g.query]);
  });

  it('exits 3 with capability_catalog_unavailable when the catalog is off', async () => {
    serve(true);
    const { stdout, code } = await cli('check', '--state', 'NY', '--coverage', 'gl', '--json');
    expect(code).toBe(3);
    expect(JSON.parse(stdout).error.code).toBe('capability_catalog_unavailable');
    const viaTool = await STDIO_TOOLS.find((t) => t.name === 'check_capability')!.run({ state: 'NY', coverage: 'gl' });
    expect(viaTool.isError).toBe(true);
    expect((viaTool.structuredContent as { error: { code: string } }).error.code).toBe('capability_catalog_unavailable');
  });

  it('refuses a revenue or employee count that is not a number, before any call', async () => {
    serve();
    const { stdout, code } = await cli('check', '--state', 'NY', '--coverage', 'cyber', '--revenue', '20M', '--json');
    expect(code).toBe(2);
    expect(JSON.parse(stdout).error.code).toBe('invalid_input');
    expect(sent).toEqual([]);
    const bad = await cli('check', '--state', 'NY', '--coverage', 'gl', '--employees', 'ten', '--json');
    expect(bad.code).toBe(2);
  });

  it('applies --coverage to the JSON summary too', async () => {
    const summary = {
      version: 'cc_x', generated_at: 'g', valid_through: 'v',
      coverages: ['GL', 'WC'].map((key) => ({ key, name: key, bands: { small: { instant: [], instant_with_revenue_limit: [], placeable: [] }, mid: { instant: [], instant_with_revenue_limit: [], placeable: [] } } })),
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(summary), { status: 200 })));
    const { stdout, code } = await cli('capabilities', '--coverage', 'gl', '--json');
    expect(code).toBe(0);
    expect(JSON.parse(stdout).data.coverages.map((c: { key: string }) => c.key)).toEqual(['GL']);
  });
});
