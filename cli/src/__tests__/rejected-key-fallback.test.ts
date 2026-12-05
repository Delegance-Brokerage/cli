/**
 * A saved API key the server rejects (expired, revoked or invalid) must not
 * block a quote-tier command: quotes need no key, so `appetite match` and
 * `quote start` fall back to the keyless tier and say once that the saved key
 * was not accepted. Found by a live smoke test of 0.4.1 on 2026-11-23: an
 * expired key made `appetite match` exit 3 with auth_failed.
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

vi.mock('../utils/pending-signup', () => ({
  loadPendingSignup: () => null,
  savePendingSignup: () => {},
  clearPendingSignup: () => {},
}));

import { createProgram } from '../program';
import { finalizeEnvelope, resetEnvelopeState } from '../utils/envelope';
import { resetInstallIdCache } from '../utils/install-id';
import { resetRejectedKeyNotice } from '../utils/rejected-key';

const FAKE_KEY = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
const QUOTE_ID = '22222222-2222-4222-8222-222222222222';
let home: string;
let stderr: string[];

async function run(...argv: string[]): Promise<{ exitCode: number | null; envelope: any }> {
  let stdout = '';
  let exitCode: number | null = null;
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { stdout += String(s); return true; }) as never);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { stderr.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { stderr.push(a.join(' ')); });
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

const EXPIRED = { error: 'Unauthorized', reason: 'key_expired', message: 'This API key expired. Run "delegance auth login" to sign in again.', traceId: 't-1' };
const INVALID = { error: 'Unauthorized', message: 'Invalid or missing API key.', traceId: 't-2' };

const APPETITE = {
  indicative: true,
  bindable: false,
  naics: { code: '722515', source: 'caller', confidence: null },
  state: 'TX',
  lines: [{ coverage: 'general_liability', verdict: 'eligible', carriers: ['chubb', 'coterie'], maybeCarriers: [], cfPolicyType: 'CGL', blocker: null }],
  unavailable: null,
};

/** The keyed routes answer 401 with `rejection`; every keyless route answers `keyless`. */
function stubServer(rejection: Record<string, unknown>, keyless: (route: string) => unknown) {
  const spy = vi.fn(async (url: string, init: RequestInit) => {
    const u = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (u.includes('/api/v1/keyless/')) {
      // A keyless call must never carry the rejected key.
      if (Object.keys(headers).some((h) => h.toLowerCase() === 'authorization')) {
        return new Response(JSON.stringify(rejection), { status: 401 });
      }
      return new Response(JSON.stringify({ data: keyless(u.split('/api/v1/keyless/')[1]) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify(rejection), { status: 401, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

beforeEach(() => {
  key.value = FAKE_KEY;
  stderr = [];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-home-'));
  vi.stubEnv('DELEGANCE_HOME', home);
  vi.stubEnv('DELEGANCE_INSTALL_ID', '');
  resetInstallIdCache();
  resetEnvelopeState();
  resetRejectedKeyNotice();
  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function noticeLines(): string[] {
  return stderr.filter((l) => /saved API key/i.test(l));
}

describe('appetite match with a saved key the server rejects', () => {
  it('runs keyless after an expired key and says once that the key expired', async () => {
    const spy = stubServer(EXPIRED, () => APPETITE);
    const r = await run('appetite', 'match', '--state', 'TX', '--coverage', 'GL', '--naics', '722515', '--json');
    expect(r.exitCode).toBeNull();
    expect(r.envelope).toMatchObject({ ok: true, command: 'appetite match', data: { lines: [{ verdict: 'eligible' }] } });
    expect(r.envelope.notices).toEqual([expect.stringMatching(/saved API key expired/i)]);
    expect(noticeLines()).toHaveLength(1);
    const keylessCall = spy.mock.calls.find(([u]) => String(u).includes('/api/v1/keyless/appetite'));
    expect(keylessCall).toBeTruthy();
  });

  it('runs keyless after an invalid key, naming the key as not accepted', async () => {
    stubServer(INVALID, () => APPETITE);
    const r = await run('appetite', 'match', '--state', 'TX', '--coverage', 'GL', '--naics', '722515', '--json');
    expect(r.exitCode).toBeNull();
    expect(r.envelope.notices).toEqual([expect.stringMatching(/saved API key was not accepted/i)]);
  });

  it.each([
    [403, { error: 'Forbidden', message: 'Missing scope appetite:read' }],
    [404, { error: 'Not Found' }],
  ])('runs keyless when the partner match answers %i (no appetite:read scope, or partner API off)', async (status, body) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).includes('/api/v1/keyless/')
      ? new Response(JSON.stringify({ data: APPETITE }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      : new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))));
    const r = await run('appetite', 'match', '--state', 'TX', '--coverage', 'GL', '--naics', '722515', '--json');
    expect(r.exitCode).toBeNull();
    expect(r.envelope.notices).toEqual([expect.stringMatching(new RegExp(`saved API key cannot run the partner appetite match here \\(HTTP ${status}\\)`))]);
  });

  it('falls back only on the start: a queued match whose poll 404s fails, with no keyless call (bugbot #8405)', async () => {
    const spy = vi.fn(async (url: string, init: RequestInit) => {
      const u = String(url);
      if (u.includes('/api/v1/keyless/')) return new Response(JSON.stringify({ data: APPETITE }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if ((init?.method ?? 'GET') === 'POST') {
        return new Response(JSON.stringify({ jobId: 'job-1', statusUrl: '/api/v1/appetite/match/job-1', estimatedSeconds: 1, traceId: 't-3' }), { status: 202, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', spy);
    const r = await run('appetite', 'match', '--state', 'TX', '--coverage', 'GL', '--naics', '722515', '--json');
    expect(r.exitCode).not.toBeNull();
    expect(r.envelope.ok).toBe(false);
    expect(r.envelope.notices).toBeUndefined();
    expect(spy.mock.calls.some(([u]) => String(u).includes('/api/v1/keyless/'))).toBe(false);
  });

  it('still fails a servicing command on the rejected key (no keyless path there)', async () => {
    stubServer(EXPIRED, () => ({}));
    const r = await run('policy', 'list', '--json');
    expect(r.envelope?.error).toMatchObject({ code: 'auth_failed' });
    expect(r.exitCode).toBe(3);
    expect(noticeLines()).toHaveLength(0);
  });
});

describe('quote start with a saved key the server rejects', () => {
  it('starts the keyless quote after the keyed start is refused', async () => {
    const spy = stubServer(EXPIRED, () => ({ status: 'collecting', quoteId: QUOTE_ID, quoteToken: 'tok-1', questions: [], bindable: false, citations: [] }));
    const r = await run('quote', 'start', '--coverage', 'gl', '--business', 'Bean There LLC', '--description', 'coffee shop', '--employees', '2-10',
      '--street', '1 Main St', '--city', 'Austin', '--state', 'TX', '--zip', '78701', '--json');
    expect(r.exitCode).toBeNull();
    expect(r.envelope).toMatchObject({ ok: true, command: 'quote start', data: { quoteId: QUOTE_ID } });
    expect(r.envelope.notices).toEqual([expect.stringMatching(/saved API key expired/i)]);
    expect(spy.mock.calls.some(([u]) => String(u).endsWith('/api/v1/keyless/quotes'))).toBe(true);
  });

  it('keeps a 403 on the keyed start as an error: only a refused key falls back here', async () => {
    const spy = vi.fn(async (url: string) => (String(url).includes('/api/v1/keyless/')
      ? new Response(JSON.stringify({ data: {} }), { status: 200 })
      : new Response(JSON.stringify({ error: 'Forbidden', message: 'Missing scope' }), { status: 403, headers: { 'Content-Type': 'application/json' } })));
    vi.stubGlobal('fetch', spy);
    const r = await run('quote', 'start', '--coverage', 'gl', '--json');
    expect(r.exitCode).not.toBeNull();
    expect(r.envelope.ok).toBe(false);
    expect(spy.mock.calls.some(([u]) => String(u).includes('/api/v1/keyless/'))).toBe(false);
  });
});
