/**
 * One-step login (spec 2026-11-10-cli-one-step-login-design.md D1, D4, D5):
 * `delegance login`, the first-run "Sign in with your browser?" prompt, and
 * the "Quotes are free" hint that follows the server's keyless status.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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

const KEY = 'dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345';
const key = vi.hoisted(() => ({ value: undefined as string | undefined }));
const sdk = vi.hoisted(() => ({ list: vi.fn(), clientKeys: [] as string[] }));
const login = vi.hoisted(() => ({ fn: vi.fn() }));

vi.mock('../utils/config', async (orig) => ({
  ...(await orig<typeof import('../utils/config')>()),
  getApiKey: () => key.value,
  getBaseUrl: () => 'https://portal.example',
  migrateLegacyConfigKey: () => 'none',
}));

vi.mock('@delegance/sdk', async () => {
  const actual = await vi.importActual<typeof import('@delegance/sdk')>('@delegance/sdk');
  class DeleganceClient {
    policies = { list: sdk.list };

    constructor(cfg: { apiKey: string }) { sdk.clientKeys.push(cfg.apiKey); }
  }
  return { ...actual, DeleganceClient };
});

vi.mock('../commands/auth', async (orig) => ({
  ...(await orig<typeof import('../commands/auth')>()),
  loginWithBrowser: login.fn,
}));

import inquirer from 'inquirer';
import { createProgram } from '../program';
import { createAuthCommand, createLoginCommand } from '../commands/auth';
import { shouldOfferBrowserLogin, shouldProbeKeylessStatus } from '../utils/first-run-login';
import { keylessTierEnabled, cachedKeylessTierEnabled, resetKeylessStatusCache } from '../utils/keyless-status';
import { failKeyRequired } from '../utils/client';
import { EXIT, finalizeEnvelope, resetEnvelopeState } from '../utils/envelope';
import { keyRequiredError } from '../access-tiers';
import * as output from '../utils/output';

interface Run { exitCode: number | null; stdout: string; stderr: string; envelope: any }

async function run(...argv: string[]): Promise<Run> {
  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { stdout += String(s); return true; }) as never);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { stdout += `${a.join(' ')}\n`; });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { stderr += `${a.join(' ')}\n`; });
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
  const text = stdout.trim();
  let envelope: any = null;
  try { envelope = text ? JSON.parse(text) : null; } catch { envelope = null; }
  return { exitCode, stdout, stderr, envelope };
}

const setTTY = (on: boolean) => {
  Object.defineProperty(process.stdin, 'isTTY', { value: on, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: on, configurable: true });
};

/** The status route's answer: `true`/`false` as 200 bodies, or a thrown fetch. */
function stubStatus(answer: boolean | 'reject') {
  const fetchMock = vi.fn(async () => {
    if (answer === 'reject') throw new TypeError('fetch failed');
    return new Response(JSON.stringify({ data: { enabled: answer } }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const savedCI = process.env.CI;

beforeEach(() => {
  key.value = undefined;
  sdk.list.mockReset().mockResolvedValue({ policies: [], count: 0 });
  sdk.clientKeys.length = 0;
  login.fn.mockReset();
  delete process.env.CI;
  resetEnvelopeState();
  resetKeylessStatusCache();
  setTTY(false);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (savedCI === undefined) delete process.env.CI;
  else process.env.CI = savedCI;
});

describe('shouldOfferBrowserLogin', () => {
  const base = { hasKey: false, tier: 'servicing' as const, commandPath: 'policy list', canPrompt: true };

  it.each([
    ['a terminal, a servicing command, no key', base, true],
    ['no terminal (or --json, or CI: canPrompt is false)', { ...base, canPrompt: false }, false],
    ['a key is set', { ...base, hasKey: true }, false],
    ['a quote command', { ...base, tier: 'quote' as const, commandPath: 'quote start' }, false],
    ['an identity command', { ...base, tier: 'identity' as const, commandPath: 'bind' }, false],
    ['auth status', { ...base, commandPath: 'auth status' }, false],
    ['keys list', { ...base, commandPath: 'keys list' }, false],
    ['whoami (the same as auth status)', { ...base, commandPath: 'whoami' }, false],
  ])('%s', (_label, d, want) => {
    expect(shouldOfferBrowserLogin(d)).toBe(want);
  });

  it('probes the keyless status only on a keyed refusal path', () => {
    expect(shouldProbeKeylessStatus({ hasKey: false, tier: 'servicing', commandPath: 'policy list' })).toBe(true);
    expect(shouldProbeKeylessStatus({ hasKey: false, tier: 'identity', commandPath: 'bind' })).toBe(true);
    expect(shouldProbeKeylessStatus({ hasKey: true, tier: 'servicing', commandPath: 'policy list' })).toBe(false);
    expect(shouldProbeKeylessStatus({ hasKey: false, tier: 'quote', commandPath: 'quote start' })).toBe(false);
    expect(shouldProbeKeylessStatus({ hasKey: false, tier: 'servicing', commandPath: 'auth status' })).toBe(false);
  });
});

describe('the first-run prompt', () => {
  it('on a terminal: asks, signs in, and the command runs with the new key', async () => {
    setTTY(true);
    stubStatus(false);
    login.fn.mockImplementation(async () => { key.value = KEY; });
    const prompt = vi.spyOn(inquirer, 'prompt').mockResolvedValue({ signIn: true } as never);
    const r = await run('policy', 'list');
    expect(prompt).toHaveBeenCalledTimes(1);
    expect((prompt.mock.calls[0][0] as any)[0]).toMatchObject({ type: 'confirm', message: 'Sign in with your browser?', default: true });
    expect(login.fn).toHaveBeenCalledWith(true, false);
    expect(r.exitCode).toBeNull();
    expect(sdk.list).toHaveBeenCalledTimes(1);
    expect(sdk.clientKeys).toEqual([KEY]);
  });

  it('on a terminal, answered no: the usual refusal, exit 3', async () => {
    setTTY(true);
    stubStatus(false);
    vi.spyOn(inquirer, 'prompt').mockResolvedValue({ signIn: false } as never);
    const r = await run('policy', 'list');
    expect(login.fn).not.toHaveBeenCalled();
    expect(r.exitCode).toBe(EXIT.auth);
    expect(sdk.list).not.toHaveBeenCalled();
  });

  it('Ctrl-C in the prompt exits 130', async () => {
    setTTY(true);
    stubStatus(false);
    vi.spyOn(inquirer, 'prompt').mockRejectedValue(Object.assign(new Error('User force closed the prompt'), { name: 'ExitPromptError' }));
    const r = await run('policy', 'list');
    expect(r.exitCode).toBe(130);
    expect(login.fn).not.toHaveBeenCalled();
  });

  it('without a terminal: no prompt, exit 3 and the api_key_required envelope', async () => {
    stubStatus(false);
    const prompt = vi.spyOn(inquirer, 'prompt');
    const r = await run('policy', 'list', '--json');
    expect(prompt).not.toHaveBeenCalled();
    expect(r.exitCode).toBe(EXIT.auth);
    expect(r.envelope).toMatchObject({ ok: false, command: 'policy list', error: { code: 'api_key_required', fix: 'delegance signup' } });
  });

  it('without a terminal and without --json: no prompt, exit 3', async () => {
    stubStatus(false);
    const prompt = vi.spyOn(inquirer, 'prompt');
    const r = await run('policy', 'list');
    expect(prompt).not.toHaveBeenCalled();
    expect(r.exitCode).toBe(EXIT.auth);
    expect(r.stdout + r.stderr).toContain('Run "delegance login" to sign in with your browser, or set DELEGANCE_API_KEY.');
  });

  it('with --json on a terminal: no prompt', async () => {
    setTTY(true);
    stubStatus(false);
    const prompt = vi.spyOn(inquirer, 'prompt');
    const r = await run('policy', 'list', '--json');
    expect(prompt).not.toHaveBeenCalled();
    expect(r.exitCode).toBe(EXIT.auth);
    expect(r.envelope?.error?.code).toBe('api_key_required');
  });

  it('in CI on a terminal: no prompt', async () => {
    setTTY(true);
    process.env.CI = 'true';
    stubStatus(false);
    const prompt = vi.spyOn(inquirer, 'prompt');
    const r = await run('policy', 'list');
    expect(prompt).not.toHaveBeenCalled();
    expect(r.exitCode).toBe(EXIT.auth);
  });

  it('with a key: no prompt and no status probe', async () => {
    setTTY(true);
    key.value = KEY;
    const fetchMock = stubStatus(true);
    const prompt = vi.spyOn(inquirer, 'prompt');
    const r = await run('policy', 'list');
    expect(prompt).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.exitCode).toBeNull();
  });
});

describe('the "Quotes are free" hint follows the server', () => {
  it('keyRequiredError says it only with keylessQuotes true', () => {
    for (const tier of ['servicing', 'identity'] as const) {
      expect(keyRequiredError(tier, 'X').message).not.toContain('Quotes are free');
      expect(keyRequiredError(tier, 'X', { keylessQuotes: false }).message).not.toContain('Quotes are free');
      expect(keyRequiredError(tier, 'X', { keylessQuotes: true }).message).toContain('Quotes are free and need no key');
    }
  });

  it('a refused command prints it when the status route says on', async () => {
    const fetchMock = stubStatus(true);
    const r = await run('policy', 'list', '--json');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe('https://portal.example/api/v1/keyless/status');
    expect(r.envelope?.error?.message).toContain('Quotes are free and need no key');
  });

  it('and leaves it out when the route says off or cannot be reached', async () => {
    for (const answer of [false, 'reject'] as const) {
      resetKeylessStatusCache();
      resetEnvelopeState();
      stubStatus(answer);
      const r = await run('policy', 'list', '--json');
      expect(r.exitCode).toBe(EXIT.auth);
      expect(r.envelope?.error?.message).not.toContain('Quotes are free');
      vi.restoreAllMocks();
    }
  });

  it('failKeyRequired prints it only after the probe said on', async () => {
    const infos: string[] = [];
    vi.spyOn(output, 'error').mockImplementation(() => {});
    vi.spyOn(output, 'info').mockImplementation((m: string) => { infos.push(m); });
    vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit:${c}`); }) as never);
    expect(() => failKeyRequired('policy list')).toThrow('exit:3');
    expect(infos.join('\n')).not.toContain('Quotes are free');
    stubStatus(true);
    await keylessTierEnabled();
    infos.length = 0;
    expect(() => failKeyRequired('policy list')).toThrow('exit:3');
    expect(infos.join('\n')).toContain('Quotes are free');
  });
});

describe('keylessTierEnabled', () => {
  const respond = (res: Response | Error) => {
    vi.stubGlobal('fetch', vi.fn(async () => { if (res instanceof Error) throw res; return res; }));
  };

  it('is false when fetch rejects', async () => {
    respond(new TypeError('fetch failed'));
    expect(await keylessTierEnabled()).toBe(false);
  });

  it('is false on a non-200', async () => {
    respond(new Response(JSON.stringify({ data: { enabled: true } }), { status: 503 }));
    expect(await keylessTierEnabled()).toBe(false);
  });

  it.each([['not json'], [JSON.stringify({ enabled: true })], [JSON.stringify({ data: { enabled: 'true' } })], ['null']])('is false on a malformed body %s', async (body) => {
    respond(new Response(body, { status: 200 }));
    expect(await keylessTierEnabled()).toBe(false);
  });

  it('is true on {data:{enabled:true}}, asks once, and caches the answer', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { enabled: true } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(cachedKeylessTierEnabled()).toBe(false);
    expect(await keylessTierEnabled()).toBe(true);
    expect(await keylessTierEnabled()).toBe(true);
    expect(cachedKeylessTierEnabled()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('delegance login', () => {
  const longs = (cmd: ReturnType<typeof createLoginCommand>) => cmd.options.map((o) => o.long).sort();

  it('exists at the top level', () => {
    expect(createProgram().commands.map((c) => c.name())).toContain('login');
  });

  it('takes exactly the options of auth login', () => {
    const authLogin = createAuthCommand().commands.find((c) => c.name() === 'login')!;
    expect(longs(createLoginCommand())).toEqual(longs(authLogin));
    expect(longs(createLoginCommand())).toEqual(['--key', '--no-browser', '--paste', '--skip-verify', '--verbose']);
  });
});
