/**
 * Keyless quoting from the CLI: no API key, the anonymous install id on every
 * call, agent-supplied answers passed through, the quote token kept on this
 * machine, and `signup` carrying the quote into the new account.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('conf', () => {
  class MockConf {
    private store: Record<string, unknown> = {};

    get(k: string) { return this.store[k]; }

    set(k: string, v: unknown) { this.store[k] = v; }

    delete(k: string) { delete this.store[k]; }

    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});

const key = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('../utils/config', async (orig) => ({
  ...(await orig<typeof import('../utils/config')>()),
  getApiKey: () => key.value,
  getBaseUrl: () => 'https://portal.example',
  migrateLegacyConfigKey: () => 'none',
  storeApiKey: vi.fn(),
  setConfig: vi.fn(),
}));

// The pending signup lives in the real ~/.delegance; keep it in memory here.
const pending = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../utils/pending-signup', () => ({
  loadPendingSignup: () => pending.value,
  savePendingSignup: (p: unknown) => { pending.value = p; },
  clearPendingSignup: () => { pending.value = null; },
}));

const signupSdk = vi.hoisted(() => ({
  getTerms: vi.fn(),
  createAccount: vi.fn(),
  enroll: vi.fn(),
  requestVerification: vi.fn(),
  waitForKey: vi.fn(),
}));
vi.mock('@delegance/sdk', async (orig) => ({
  ...(await orig<typeof import('@delegance/sdk')>()),
  createSignup: vi.fn(() => signupSdk),
}));

import { createProgram } from '../program';
import { finalizeEnvelope, resetEnvelopeState } from '../utils/envelope';
import { resetInstallIdCache } from '../utils/install-id';
import { loadKeylessQuote, saveKeylessQuote } from '../utils/keyless-quotes';
import { keylessStartMissing, businessFromOptions } from '../commands/keyless-quote';
import { prefillFromQuote } from '../commands/signup';
import { detectAgent } from '../utils/agent-detect';

const QUOTE_ID = '11111111-1111-4111-8111-111111111111';
let home: string;

async function run(...argv: string[]): Promise<{ exitCode: number | null; envelope: any }> {
  let stdout = '';
  let exitCode: number | null = null;
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { stdout += String(s); return true; }) as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code ?? 0;
    finalizeEnvelope(exitCode);
    throw new Error(`exit:${code}`);
  }) as never);
  try {
    await createProgram().parseAsync(['node', 'delegance', ...argv]);
  } catch (e) {
    if (!/^exit:/.test((e as Error).message)) throw e;
  }
  return { exitCode, envelope: stdout.trim() ? JSON.parse(stdout) : null };
}

function stubFetch(handler: (url: string, init: RequestInit) => unknown): ReturnType<typeof vi.fn> {
  const fetchSpy = vi.fn(async (url: string, init: RequestInit) => {
    const { status = 200, body } = handler(url, init) as { status?: number; body: unknown };
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchSpy);
  return fetchSpy;
}

beforeEach(() => {
  key.value = undefined;
  pending.value = null;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-home-'));
  vi.stubEnv('DELEGANCE_HOME', home);
  vi.stubEnv('DELEGANCE_INSTALL_ID', '');
  vi.stubEnv('CLAUDECODE', '1');
  resetInstallIdCache();
  resetEnvelopeState();
  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('quote start with no API key', () => {
  const flags = ['--coverage', 'wc', '--business', 'Fischer Earthworks LLC', '--description', 'excavation contractor', '--employees', '2-10',
    '--street', '100 Main St', '--city', 'Boise', '--state', 'ID', '--zip', '83702'];

  it('starts a real carrier quote on the keyless tier with the install id and agent, and keeps the token local', async () => {
    const answersFile = path.join(home, 'answers.json');
    fs.writeFileSync(answersFile, JSON.stringify([{ field: 'annual_payroll', value: 28000, source: { kind: 'file', name: 'payroll.csv' } }]));
    const fetchSpy = stubFetch(() => ({
      body: { data: { status: 'collecting', quoteId: QUOTE_ID, quoteToken: 'tok-1', questions: [{ id: 'q1', label: 'Payroll', type: 'text', required: true }], bindable: false, citations: [] } },
    }));
    const r = await run('quote', 'start', ...flags, '--agent-answers', answersFile, '--json');
    expect(r.exitCode).toBeNull();
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://portal.example/api/v1/keyless/quotes');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Delegance-Install-Id']).toMatch(/^dlgi_[0-9a-f]{32}$/);
    expect(headers['X-Delegance-Agent']).toBe('claude-code');
    expect(headers['User-Agent']).toMatch(/^delegance-cli\/0\.5\.1 .* agent\/claude-code$/);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ coverages: ['wc'], business: { name: 'Fischer Earthworks LLC', address: { state: 'ID' } }, agentAnswers: [{ field: 'annual_payroll' }] });
    // The envelope carries the quote id and the next command, never the token.
    expect(r.envelope).toMatchObject({ ok: true, command: 'quote start', data: { quoteId: QUOTE_ID, status: 'collecting', next: { command: expect.stringContaining(`quote submit ${QUOTE_ID}`) } } });
    expect(JSON.stringify(r.envelope)).not.toContain('tok-1');
    expect(loadKeylessQuote(QUOTE_ID)).toMatchObject({ quoteToken: 'tok-1', business: { name: 'Fischer Earthworks LLC', zip: '83702' } });
  });

  it('stores the agent-supplied profile on the local record, so signup can prefill it', async () => {
    const answersFile = path.join(home, 'answers.json');
    fs.writeFileSync(answersFile, JSON.stringify([
      { field: 'business_description', value: 'excavation contractor', source: { kind: 'file', name: 'site.html' } },
      { field: 'street_address', value: '100 Main St', source: { kind: 'file', name: 'w9.pdf' } },
      { field: 'zip_code', value: '83702', source: { kind: 'file', name: 'w9.pdf' } },
    ]));
    const fetchSpy = stubFetch(() => ({ body: { data: { status: 'collecting', quoteId: QUOTE_ID, quoteToken: 'tok-1', questions: [], bindable: false, citations: [] } } }));
    const r = await run('quote', 'start', '--coverage', 'wc', '--business', 'Fischer Earthworks LLC', '--employees', '2-10',
      '--city', 'Boise', '--state', 'ID', '--agent-answers', answersFile, '--json');
    expect(r.exitCode).toBeNull();
    // The server body is unchanged: it reads the agent answers itself.
    expect(JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body)).business).not.toHaveProperty('description');
    expect(loadKeylessQuote(QUOTE_ID)?.business).toMatchObject({
      name: 'Fischer Earthworks LLC', description: 'excavation contractor', street: '100 Main St', city: 'Boise', zip: '83702',
    });
  });

  it('names the missing business flags (exit 2) and calls nothing', async () => {
    const fetchSpy = stubFetch(() => ({ body: {} }));
    const r = await run('quote', 'start', '--coverage', 'gl', '--json');
    expect(r.exitCode).toBe(2);
    expect(r.envelope.error).toMatchObject({ code: 'missing_input', missing: ['--business', '--description', '--employees', '--street', '--city', '--state', '--zip'] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports a keyless cap as exit 4 with the limit and the signup fix', async () => {
    stubFetch(() => ({ status: 429, body: { code: 'keyless_limit_reached', message: 'cap', limit: { kind: 'carrier_session', scope: 'install', cap: 5 }, upgrade: { command: 'delegance signup' } } }));
    const r = await run('quote', 'start', ...flags, '--json');
    expect(r.exitCode).toBe(4);
    expect(r.envelope.error).toMatchObject({ code: 'keyless_limit_reached', fix: 'delegance signup', retryAfter: 3600, details: { limit: { cap: 5 } } });
  });
});

describe('quote submit / status / doc upload on a keyless quote', () => {
  beforeEach(() => {
    saveKeylessQuote({ quoteId: QUOTE_ID, quoteToken: 'tok-1', coverages: ['wc'], business: { name: 'Fischer' }, createdAt: new Date().toISOString() });
  });

  it('submits with the stored token and no session version', async () => {
    const file = path.join(home, 'a.json');
    fs.writeFileSync(file, JSON.stringify({ q1: '28000' }));
    const fetchSpy = stubFetch(() => ({ body: { data: { status: 'submitted', bindable: false } } }));
    const r = await run('quote', 'submit', QUOTE_ID, '--answers', file, '--no-wait', '--json');
    expect(r.exitCode).toBeNull();
    expect(JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body))).toEqual({ quoteToken: 'tok-1', quoteId: QUOTE_ID, answers: { q1: '28000' } });
    expect(r.envelope.data).toMatchObject({ quoteId: QUOTE_ID, status: 'submitted' });
  });

  it('reads status, every quote not bindable', async () => {
    stubFetch(() => ({ body: { data: { status: 'quoted', quotes: [{ carrier: 'pie', premium: '1450', status: 'quoted', bindable: false }], bindable: false } } }));
    const r = await run('quote', 'status', QUOTE_ID, '--json');
    expect(r.envelope.data.quotes[0]).toMatchObject({ bindable: false });
  });

  it('a partial upload failure is an error envelope with every file result', async () => {
    const good = path.join(home, 'dec.pdf');
    fs.writeFileSync(good, 'pdf');
    stubFetch(() => ({ status: 201, body: { data: { documentId: 'd1', fileName: 'dec.pdf', documentType: 'policy', limitPerQuote: 5 } } }));
    const r = await run('doc', 'upload', good, path.join(home, 'missing.pdf'), '--quote', QUOTE_ID, '--json');
    expect(r.exitCode).toBe(1);
    expect(r.envelope).toMatchObject({ ok: false, error: { code: 'upload_partial', details: { results: [{ status: 'uploaded' }, { status: 'error' }] } } });
  });

  it('refuses a file over 10 MB from its size, before reading or sending it', async () => {
    const big = path.join(home, 'big.pdf');
    fs.writeFileSync(big, Buffer.alloc(10 * 1024 * 1024 + 1));
    const fetchSpy = stubFetch(() => ({ body: {} }));
    const r = await run('doc', 'upload', big, '--quote', QUOTE_ID, '--json');
    expect(r.exitCode).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.envelope.error.details.results[0]).toMatchObject({ status: 'error', error: expect.stringContaining('10 MB') });
  });

  it('refuses a document upload with no key and no --quote', async () => {
    const r = await run('doc', 'upload', 'x.pdf', '--json');
    expect(r.exitCode).toBe(2);
    expect(r.envelope.error.missing).toEqual(['--quote']);
  });
});

describe('signup carries the keyless quote', () => {
  beforeEach(() => {
    saveKeylessQuote({
      quoteId: QUOTE_ID,
      quoteToken: 'tok-1',
      coverages: ['wc'],
      business: { name: 'Fischer Earthworks LLC', description: 'excavation contractor', employees: '2-10', street: '100 Main St', city: 'Boise', state: 'ID', zip: '83702' },
      createdAt: new Date().toISOString(),
    });
    signupSdk.getTerms.mockResolvedValue({ version: '2026-10-05', termsUrl: 't', privacyUrl: 'p', slaUrl: 's', summaries: [], brokerReview: { email: 'e', command: 'c' } });
    signupSdk.enroll.mockResolvedValue({ enrollmentId: 'enr-1', expiresAt: '2026-10-22T00:00:00Z' });
    signupSdk.requestVerification.mockResolvedValue({});
  });

  it('claims the quote company instead of creating one, with only email, name and terms typed', async () => {
    const fetchSpy = stubFetch(() => ({ status: 201, body: { success: true, carried: true, company: { id: 'co-1' }, bootstrapKey: 'dlg_boot1234_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' } }));
    const r = await run('signup', '--email', 'sean@fischer.com', '--first', 'Sean', '--last', 'F', '--accept-terms', '--no-wait');
    expect(r.exitCode).toBeNull();
    expect(signupSdk.createAccount).not.toHaveBeenCalled();
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://portal.example/api/v1/keyless/claim');
    expect(JSON.parse(String(init.body))).toEqual({ quoteToken: 'tok-1', contactEmail: 'sean@fischer.com' });
    expect(signupSdk.enroll).toHaveBeenCalledWith('dlg_boot1234_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', expect.objectContaining({ firstName: 'Sean', termsAccepted: true }));
    expect(loadKeylessQuote(QUOTE_ID)?.claimedAt).toBeTruthy();
  });

  it('refuses to carry the quote when the typed business is a different one', async () => {
    const fetchSpy = stubFetch(() => ({ body: {} }));
    const r = await run('signup', '--email', 'a@b.com', '--first', 'A', '--last', 'B', '--business', 'Other Bakery LLC', '--accept-terms', '--no-wait', '--json');
    expect(r.exitCode).toBe(2);
    expect(r.envelope.error).toMatchObject({ code: 'missing_input', missing: ['--business'] });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(loadKeylessQuote(QUOTE_ID)?.claimedAt).toBeUndefined();
  });

  it('keeps the quote unclaimed when the claim fails', async () => {
    stubFetch(() => ({ status: 409, body: { code: 'already_registered', message: 'This email already has a Delegance account.' } }));
    const r = await run('signup', '--email', 'sean@fischer.com', '--first', 'Sean', '--last', 'F', '--accept-terms', '--no-wait', '--json');
    expect(r.exitCode).not.toBe(0);
    expect(r.envelope.error.code).toBe('already_registered');
    expect(loadKeylessQuote(QUOTE_ID)?.claimedAt).toBeUndefined();
  });

  it('--no-carry opens a fresh account', async () => {
    signupSdk.createAccount.mockResolvedValue({ companyId: 'co-2', bootstrapKey: 'dlg_boot5678_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' });
    const fetchSpy = stubFetch(() => ({ body: {} }));
    await run('signup', '--no-carry', '--email', 'a@b.com', '--business', 'B', '--first', 'A', '--last', 'B', '--industry', 'bakery',
      '--size', '1', '--street', '1 Main', '--city', 'Austin', '--state', 'TX', '--zip', '78701', '--accept-terms', '--no-wait');
    expect(signupSdk.createAccount).toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('a carried quote before the email is confirmed', () => {
  beforeEach(() => {
    saveKeylessQuote({ quoteId: QUOTE_ID, quoteToken: 'tok-1', coverages: ['wc'], business: { name: 'Fischer' }, createdAt: new Date().toISOString(), claimedAt: new Date().toISOString() });
  });

  it('still reads status keyless while no API key exists', async () => {
    const fetchSpy = stubFetch(() => ({ body: { data: { status: 'quoted', quotes: [], bindable: false } } }));
    const r = await run('quote', 'status', QUOTE_ID, '--json');
    expect(r.exitCode).toBeNull();
    expect(String(fetchSpy.mock.calls[0][0])).toBe('https://portal.example/api/v1/keyless/quotes/status');
    expect(JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body))).toMatchObject({ quoteToken: 'tok-1' });
  });

  it('stays keyless while the signup waits on the email, even with an older key on the machine', async () => {
    key.value = 'dlg_live1234_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    pending.value = { enrollmentId: 'enr-1', companyId: 'co-1', carriedQuoteId: QUOTE_ID, email: 'sean@fischer.com' };
    const fetchSpy = stubFetch(() => ({ body: { data: { status: 'quoted', quotes: [], bindable: false } } }));
    const r = await run('quote', 'status', QUOTE_ID, '--json');
    expect(r.exitCode).toBeNull();
    expect(String(fetchSpy.mock.calls[0][0])).toBe('https://portal.example/api/v1/keyless/quotes/status');
  });

  it('reads an older pending signup without carriedQuoteId by its save time', async () => {
    key.value = 'dlg_live1234_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    pending.value = { enrollmentId: 'enr-1', companyId: 'co-1', email: 'sean@fischer.com', createdAt: '2000-01-01T00:00:00.000Z' };
    const fetchSpy = stubFetch(() => ({ body: { data: { status: 'quoted', quotes: [], bindable: false } } }));
    await run('quote', 'status', QUOTE_ID, '--json');
    expect(String(fetchSpy.mock.calls[0][0])).toBe('https://portal.example/api/v1/keyless/quotes/status');

    pending.value = { enrollmentId: 'enr-2', companyId: 'co-2', email: 'b@other.com', createdAt: '2999-01-01T00:00:00.000Z' };
    fetchSpy.mockClear();
    await run('quote', 'status', QUOTE_ID, '--json');
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/keyless/'))).toBe(false);
  });

  it('uses the keyed path when a later pending signup carried a different quote', async () => {
    key.value = 'dlg_live1234_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    pending.value = { enrollmentId: 'enr-2', companyId: 'co-2', carriedQuoteId: '11111111-2222-4333-8444-555555555555', email: 'b@other.com' };
    const fetchSpy = stubFetch(() => ({ body: {} }));
    await run('quote', 'status', QUOTE_ID, '--json');
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/keyless/'))).toBe(false);
  });

  it('moves to the keyed path once the signup key is collected', async () => {
    key.value = 'dlg_live1234_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const fetchSpy = stubFetch(() => ({ body: {} }));
    await run('quote', 'status', QUOTE_ID, '--json');
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('/keyless/'))).toBe(false);
  });
});

describe('pure helpers', () => {
  it('lets agent answers stand in for profile flags', () => {
    const missing = keylessStartMissing({ business: 'X', employees: '1' }, [
      { field: 'business_description' }, { field: 'street_address' }, { field: 'city' }, { field: 'state' }, { field: 'zip_code' },
    ]);
    expect(missing).toEqual([]);
  });

  it('builds the business body from flags, numbers parsed', () => {
    expect(businessFromOptions({ business: 'X', revenue: '$1,200,000', state: 'tx' })).toEqual({ name: 'X', revenue: 1200000, address: { state: 'TX' } });
  });

  it('prefills signup from the quote, but a flag the person passed wins', () => {
    const o: Record<string, unknown> = { business: 'Typed Name' };
    prefillFromQuote(o, { quoteId: QUOTE_ID, quoteToken: 't', coverages: [], createdAt: '', business: { name: 'Quote Name', employees: '2-10', zip: '83702' } });
    expect(o).toMatchObject({ business: 'Typed Name', size: '2-10', zip: '83702' });
  });

  it('detects the agent from documented markers, and DELEGANCE_AGENT wins', () => {
    expect(detectAgent({ CLAUDECODE: '1' })).toBe('claude-code');
    expect(detectAgent({ CODEX_SANDBOX: 'seatbelt' })).toBe('codex');
    expect(detectAgent({ CLAUDECODE: '1', DELEGANCE_AGENT: 'My Agent' })).toBe('my-agent');
    expect(detectAgent({})).toBeNull();
  });
});
