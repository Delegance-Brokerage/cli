/**
 * `delegance auth login` (browser device flow by default), `auth refresh`,
 * and the helpers behind `auth status` (spec 2026-09-24-cli-auth-hardening).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sdk = vi.hoisted(() => ({
  start: vi.fn(),
  waitForKey: vi.fn(),
  refresh: vi.fn(),
  keyInfo: vi.fn(),
}));
const stored = vi.hoisted(() => ({ calls: [] as Array<[string, unknown]>, config: {} as Record<string, unknown> }));
const opened = vi.hoisted(() => ({ urls: [] as string[] }));

vi.mock('@delegance/sdk', async () => {
  const actual = await vi.importActual<typeof import('@delegance/sdk')>('@delegance/sdk');
  class DeleganceClient {
    auth = { refresh: sdk.refresh, keyInfo: sdk.keyInfo };
    constructor(public cfg: unknown) {}
  }
  return {
    ...actual,
    DeleganceClient,
    createDeviceLogin: vi.fn(() => ({ start: sdk.start, waitForKey: sdk.waitForKey })),
    newDeviceSecret: vi.fn(() => ({ secret: 's'.repeat(64), hash: 'h'.repeat(64) })),
  };
});

vi.mock('../utils/config', async () => {
  const actual = await vi.importActual<typeof import('../utils/config')>('../utils/config');
  return {
    ...actual,
    migrateLegacyConfigKey: vi.fn(() => 'none'),
    storeApiKey: vi.fn((key: string, meta: unknown) => stored.calls.push([key, meta])),
    setConfig: vi.fn((k: string, v: unknown) => { stored.config[k] = v; }),
    setStoredKeyExpiry: vi.fn((v: unknown) => { stored.config.apiKeyExpiresAt = v; }),
    getApiKey: vi.fn(() => 'dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345'),
    getBaseUrl: vi.fn(() => 'https://portal.example'),
    getConfigValue: vi.fn((k: string) => stored.config[k] as never),
  };
});

vi.mock('../utils/browser', async () => ({
  ...(await vi.importActual<typeof import('../utils/browser')>('../utils/browser')),
  openInBrowser: vi.fn((u: string) => { opened.urls.push(u); return true; }),
}));

vi.mock('conf', () => {
  class MockConf {
    private store: Record<string, unknown> = {};
    get(key: string) { return this.store[key]; }
    set(key: string, value: unknown) { this.store[key] = value; }
    delete(key: string) { delete this.store[key]; }
    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});

import { DeleganceError } from '@delegance/sdk';
import { createProgram } from '../program';
import {
  codeLifetimeMinutes,
  describeExpiry,
  deviceLoginRefusal,
  defaultDeviceName,
  expiredCodeMessage,
  loggedInLine,
  terminalSafe,
} from '../commands/auth';
import { openerFor } from '../utils/browser';

const START = {
  loginId: 'l1',
  userCode: 'BCDF-GHJK',
  verificationUri: 'https://portal.example/portal/cli/device',
  verificationUriComplete: 'https://portal.example/portal/cli/device?code=BCDF-GHJK',
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  interval: 5,
};

async function run(...args: string[]): Promise<{ out: string; exitCode: number | null }> {
  let out = '';
  let exitCode: number | null = null;
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out += `${a.join(' ')}\n`; });
  const err = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { out += `${a.join(' ')}\n`; });
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code ?? 0;
    throw new Error(`exit ${code}`);
  }) as never);
  try {
    await createProgram().parseAsync(['node', 'delegance', ...args]);
  } catch (e) {
    if (!String(e).includes('exit')) throw e;
  } finally {
    log.mockRestore();
    err.mockRestore();
    exit.mockRestore();
  }
  return { out, exitCode };
}

beforeEach(() => {
  vi.clearAllMocks();
  // A host DELEGANCE_API_KEY (the VPS runtime env carries one) makes
  // `auth refresh` skip the stored expiry, which fails `npm publish`'s
  // prepublishOnly test run. Suites that need the env var set it themselves.
  delete process.env.DELEGANCE_API_KEY;
  stored.calls.length = 0;
  stored.config = {};
  opened.urls.length = 0;
});

const READY = {
  status: 'ready',
  apiKey: 'dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345',
  keyPrefix: 'dlg_abcd1234',
  companyId: 'co-1',
  scopes: ['read', 'write'],
  expiresAt: '2026-12-23T00:00:00.000Z',
  email: 'owner@acme.example',
  companyName: 'Acme Roofing LLC',
};

/** stdout.isTTY is what decides whether `auth login` tries the browser. */
async function withTty<T>(fn: () => Promise<T>): Promise<T> {
  const was = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try {
    return await fn();
  } finally {
    if (was) Object.defineProperty(process.stdout, 'isTTY', was);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  }
}

describe('auth login (browser)', () => {
  it('prints the treg-style screen: browser first, link as the fallback, one code line, one result line', async () => {
    sdk.start.mockResolvedValue(START);
    sdk.waitForKey.mockResolvedValue(READY);
    const { out, exitCode } = await withTty(() => run('auth', 'login'));
    expect(exitCode).toBeNull();
    expect(opened.urls).toEqual([START.verificationUriComplete]);
    expect(out).toMatchInlineSnapshot(`
      "Opening your browser to sign in…
      If it doesn't open, visit:
        https://portal.example/portal/cli/device?code=BCDF-GHJK

        Check that your browser shows this code:  BCDF-GHJK

      ✔ Logged in as owner@acme.example. Company: Acme Roofing LLC
      "
    `);
  });

  it('with --no-browser: the link without the "opening" promise', async () => {
    sdk.start.mockResolvedValue(START);
    sdk.waitForKey.mockResolvedValue(READY);
    const { out, exitCode } = await withTty(() => run('auth', 'login', '--no-browser'));
    expect(exitCode).toBeNull();
    expect(opened.urls).toEqual([]);
    expect(out).toMatchInlineSnapshot(`
      "Open this link to sign in:
        https://portal.example/portal/cli/device?code=BCDF-GHJK

        Check that your browser shows this code:  BCDF-GHJK

      ✔ Logged in as owner@acme.example. Company: Acme Roofing LLC
      "
    `);
  });

  it('never prints the device secret, the full key, the reopen hint, or the key details by default', async () => {
    sdk.start.mockResolvedValue(START);
    sdk.waitForKey.mockResolvedValue(READY);
    const { out } = await run('auth', 'login', '--no-browser');
    expect(out).not.toContain('s'.repeat(64));
    expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
    expect(out).not.toMatch(/open the link again/i);
    expect(out).not.toContain('co-1');
    expect(out).not.toContain('read, write');
    expect(out).not.toContain('credentials');
  });

  it('--verbose (or the root -v) adds the key path, company id, access and expiry, key masked', async () => {
    sdk.start.mockResolvedValue(START);
    sdk.waitForKey.mockResolvedValue(READY);
    for (const args of [['auth', 'login', '--no-browser', '--verbose'], ['-v', 'auth', 'login', '--no-browser']]) {
      const { out, exitCode } = await run(...args);
      expect(exitCode).toBeNull();
      expect(out).toContain('Logged in as owner@acme.example. Company: Acme Roofing LLC');
      expect(out).toContain('API key dlg_abcd1234...2345 saved to');
      expect(out).toMatch(/Company ID\s+co-1/);
      expect(out).toMatch(/Access\s+read, write/);
      expect(out).toMatch(/Expires\s+Dec 2\d, 2026/);
      expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
    }
  });

  it('--json keeps its envelope fields, with the key details still in messages', async () => {
    sdk.start.mockResolvedValue(START);
    sdk.waitForKey.mockResolvedValue(READY);
    const writes: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { writes.push(String(s)); return true; }) as never);
    try {
      await run('auth', 'login', '--no-browser', '--json');
    } finally {
      write.mockRestore();
    }
    const doc = JSON.parse(writes.join(''));
    expect(Object.keys(doc).sort()).toEqual(['command', 'data', 'messages', 'ok', 'schema']);
    expect(doc).toMatchObject({ ok: true, command: 'auth login', data: null });
    expect(doc.messages).toContain('Logged in as owner@acme.example. Company: Acme Roofing LLC');
    expect(doc.messages.some((m: string) => m.startsWith('API key dlg_abcd1234...2345 saved to'))).toBe(true);
    expect(JSON.stringify(doc)).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
  });

  it('names the company id when an older server sends no names', async () => {
    sdk.start.mockResolvedValue(START);
    const { email: _e, companyName: _c, ...older } = READY;
    sdk.waitForKey.mockResolvedValue(older);
    const { out } = await run('auth', 'login', '--no-browser');
    expect(out).toContain('✔ Logged in. Company: co-1');
  });

  it('polls with the device secret and stores the key with its expiry', async () => {
    sdk.start.mockResolvedValue(START);
    sdk.waitForKey.mockResolvedValue(READY);
    const { exitCode } = await run('auth', 'login', '--no-browser');
    expect(exitCode).toBeNull();
    expect(sdk.start).toHaveBeenCalledWith({ deviceSecretHash: 'h'.repeat(64), deviceName: expect.any(String) });
    expect(sdk.waitForKey).toHaveBeenCalledWith('l1', 's'.repeat(64), expect.objectContaining({ intervalMs: 5000 }));
    expect(stored.calls).toEqual([['dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345', { expiresAt: '2026-12-23T00:00:00.000Z' }]]);
    expect(stored.config.defaultCompanyId).toBe('co-1');
    expect(opened.urls).toEqual([]);
  });

  it('falls back to the paste hint when the server has no browser login', async () => {
    sdk.start.mockRejectedValue(Object.assign(new DeleganceError('Not Found', 404), {}));
    const { out, exitCode } = await run('auth', 'login', '--no-browser');
    expect(exitCode).toBe(1);
    expect(out).toContain('delegance login --key');
    expect(stored.calls).toEqual([]);
  });

  it('stores nothing when the portal user denies', async () => {
    sdk.start.mockResolvedValue(START);
    sdk.waitForKey.mockRejectedValue(Object.assign(new DeleganceError('denied', 403), { reason: 'access_denied' }));
    const { out, exitCode } = await run('auth', 'login', '--no-browser');
    expect(exitCode).toBe(1);
    expect(out).toContain('denied');
    expect(stored.calls).toEqual([]);
  });

  it('says the code expired, and how long codes last, only when it expires', async () => {
    sdk.start.mockResolvedValue(START);
    sdk.waitForKey.mockResolvedValue({ status: 'pending' });
    const { out, exitCode } = await run('auth', 'login', '--no-browser');
    expect(exitCode).toBe(1);
    expect(out).toContain('The code expired before it was approved. Codes last 10 minutes. Run "delegance login" again.');
    expect(stored.calls).toEqual([]);
    sdk.waitForKey.mockRejectedValue(Object.assign(new DeleganceError('gone', 410), { reason: 'expired' }));
    expect((await run('auth', 'login', '--no-browser')).out).toContain('Codes last 10 minutes.');
  });

  it('keeps --paste as a prompt for a key (no device flow)', async () => {
    const inquirer = (await import('inquirer')).default;
    const prompt = vi.spyOn(inquirer, 'prompt').mockResolvedValue({ apiKey: 'dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345' } as never);
    try {
      const { exitCode } = await run('auth', 'login', '--paste', '--skip-verify');
      expect(exitCode).toBeNull();
    } finally {
      prompt.mockRestore();
    }
    expect(sdk.start).not.toHaveBeenCalled();
    expect(stored.calls[0][0]).toBe('dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345');
  });

  it('keeps --key as the paste fallback (no device flow)', async () => {
    const { exitCode } = await run('auth', 'login', '--key', 'dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345', '--skip-verify');
    expect(exitCode).toBeNull();
    expect(sdk.start).not.toHaveBeenCalled();
    expect(stored.calls[0][0]).toBe('dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345');
  });
});

describe('auth refresh', () => {
  it('stores the new expiry', async () => {
    sdk.refresh.mockResolvedValue({ expiresAt: '2026-12-23T00:00:00.000Z' });
    const { exitCode } = await run('auth', 'refresh');
    expect(exitCode).toBeNull();
    expect(stored.config.apiKeyExpiresAt).toBe('2026-12-23T00:00:00.000Z');
  });

  it('explains that a portal key is not refreshable', async () => {
    sdk.refresh.mockRejectedValue(Object.assign(new DeleganceError('no', 400), { reason: 'not_refreshable' }));
    const { out, exitCode } = await run('auth', 'refresh');
    expect(exitCode).toBeNull();
    expect(out).toContain('keeps the expiry');
  });
});

describe('auth status', () => {
  beforeEach(() => {
    process.env.DELEGANCE_API_KEY = 'dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345';
  });
  afterEach(() => {
    delete process.env.DELEGANCE_API_KEY;
  });

  it('does not say Authenticated for a revoked or rejected key', async () => {
    sdk.keyInfo.mockRejectedValue(Object.assign(new DeleganceError('nope', 401), { reason: 'key_membership_revoked' }));
    const { out } = await run('auth', 'status');
    expect(out).not.toContain('Authenticated');
    expect(out).toContain('revoked');
    sdk.keyInfo.mockRejectedValue(new DeleganceError('Unauthorized', 401));
    expect((await run('auth', 'status')).out).toContain('rejected');
  });

  it('keeps Authenticated with the cached expiry when the server is unreachable', async () => {
    sdk.keyInfo.mockRejectedValue(new Error('fetch failed'));
    const { out } = await run('auth', 'status');
    expect(out).toContain('Authenticated');
  });

  it('shows the expiry the server reports', async () => {
    sdk.keyInfo.mockResolvedValue({ origin: 'cli_login', expiresAt: '2030-06-15T12:00:00.000Z' });
    const { out } = await run('auth', 'status');
    expect(out).toContain('2030');
    expect(out).toContain('browser login');
  });

  it('names the company the server reports for the key', async () => {
    sdk.keyInfo.mockResolvedValue({ origin: 'cli_login', expiresAt: '2030-06-15T12:00:00.000Z', companyId: 'c0ffee00-0000-4000-8000-000000000001' });
    stored.config.defaultCompanyId = 'c0ffee00-0000-4000-8000-000000000001';
    const { out } = await run('auth', 'status');
    expect(out).toContain('Company');
    expect(out).toContain('c0ffee00-0000-4000-8000-000000000001');
  });

  /** The --json envelope's data: it goes to process.stdout, not console.log. */
  async function statusJson(): Promise<Record<string, unknown>> {
    let written = '';
    const w = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => { written += chunk; return true; }) as never);
    try {
      await run('auth', 'status', '--json');
    } finally {
      w.mockRestore();
    }
    return JSON.parse(written).data;
  }

  it('reports the company the server says the key belongs to, never a stale saved default', async () => {
    sdk.keyInfo.mockResolvedValue({ origin: 'portal', expiresAt: null, companyId: 'c-real' });
    stored.config.defaultCompanyId = 'c-stale';
    expect((await statusJson()).companyId).toBe('c-real');
    const text = await run('auth', 'status');
    expect(text.out).toContain('c-real');
    expect(text.out).not.toContain('c-stale');
  });

  it('with DELEGANCE_API_KEY set and the server unreachable, names no company rather than the saved default', async () => {
    sdk.keyInfo.mockRejectedValue(new Error('fetch failed'));
    stored.config.defaultCompanyId = 'c-stale';
    expect((await statusJson()).companyId).toBeNull();
  });
});

describe('the account a workflow run belongs to', () => {
  afterEach(() => { delete process.env.DELEGANCE_API_KEY; });

  it('a DELEGANCE_API_KEY from the environment never takes the saved default company', async () => {
    const { currentAccount } = await import('../commands/workflow');
    stored.config.defaultCompanyId = 'c-stale';
    process.env.DELEGANCE_API_KEY = 'dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345';
    expect(currentAccount()).toMatchObject({ companyId: null, keyPrefix: 'dlg_abcd1234' });
    delete process.env.DELEGANCE_API_KEY;
    expect(currentAccount()).toMatchObject({ companyId: 'c-stale', keyPrefix: 'dlg_abcd1234' });
  });
});

describe('helpers', () => {
  it('describes expiry', () => {
    const now = new Date('2026-09-24T12:00:00Z');
    expect(describeExpiry(null, now)).toBe('Never');
    // describeExpiry prints the local calendar date, so build the expectation the same way:
    // a hard-coded day shifts by one in far-east or far-west time zones.
    const localDay = new Date('2026-12-23T12:00:00Z').toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
    expect(describeExpiry('2026-12-23T12:00:00Z', now)).toBe(`${localDay} (in 90 days)`);
    expect(describeExpiry('2026-09-01T00:00:00Z', now)).toMatch(/expired/);
  });

  it('reads the code lifetime from the start response, 10 minutes when it cannot', () => {
    const t0 = Date.parse('2026-10-16T15:32:00Z');
    expect(codeLifetimeMinutes('2026-10-16T15:42:00Z', t0)).toBe(10);
    expect(codeLifetimeMinutes('2026-10-16T15:47:00Z', t0)).toBe(15);
    expect(codeLifetimeMinutes('2026-10-16T15:32:10Z', t0)).toBe(1);
    expect(codeLifetimeMinutes('garbage', t0)).toBe(10);
    expect(codeLifetimeMinutes(undefined, t0)).toBe(10);
    expect(expiredCodeMessage(1)).toContain('Codes last 1 minute.');
  });

  it('keeps server text to one clean terminal line', () => {
    expect(terminalSafe('Acme\u001b[2J\u001b]0;pwned\u0007 Co\nLLC')).toBe('Acme[2J]0;pwned CoLLC');
    expect(terminalSafe('x'.repeat(500)).length).toBe(120);
    expect(loggedInLine({ companyId: 'co-1' })).toBe('Logged in. Company: co-1');
    expect(loggedInLine({ companyId: 'co-1', email: 'a@b.example', companyName: '\u0007' })).toBe('Logged in as a@b.example. Company: co-1');
  });

  it('maps device-login refusals', () => {
    expect(deviceLoginRefusal(Object.assign(new DeleganceError('x', 410), { reason: 'expired' }))).toContain('expired');
    expect(deviceLoginRefusal(Object.assign(new DeleganceError('x', 410), { reason: 'expired' }), 10)).toContain('Codes last 10 minutes.');
    expect(deviceLoginRefusal(Object.assign(new DeleganceError('x', 409), { reason: 'already_collected' }))).toContain('already used');
    expect(deviceLoginRefusal(new Error('x'))).toBeNull();
  });

  it('names the device for the approver, at most 64 characters', () => {
    expect(defaultDeviceName().length).toBeGreaterThan(0);
    expect(defaultDeviceName().length).toBeLessThanOrEqual(64);
  });

  it('opens the browser with a platform opener and no shell', () => {
    expect(openerFor('darwin')).toEqual({ cmd: 'open', args: [] });
    expect(openerFor('linux')).toEqual({ cmd: 'xdg-open', args: [] });
    expect(openerFor('win32')).toEqual({ cmd: 'rundll32', args: ['url.dll,FileProtocolHandler'] });
  });
});
