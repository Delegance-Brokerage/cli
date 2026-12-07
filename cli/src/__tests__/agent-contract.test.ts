/**
 * The agent contract: one JSON envelope on stdout, documented exit codes, no
 * prompt without a terminal, and the identity gate on bind, pay and servicing
 * commands when no key is set.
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

const key = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('../utils/config', async (orig) => ({
  ...(await orig<typeof import('../utils/config')>()),
  getApiKey: () => key.value,
  getBaseUrl: () => 'https://portal.example',
  migrateLegacyConfigKey: () => 'none',
}));

import { createProgram } from '../program';
import { EXIT, ENVELOPE_SCHEMA, errorEnvelope, finalizeEnvelope, beginCommand, recordError, resetEnvelopeState } from '../utils/envelope';
import { NonInteractiveError, flagFor, guardPrompts } from '../utils/prompt-guard';
import { commanderFailure, guessCommandFromArgv } from '../utils/entry';
import { CommanderError } from 'commander';
import inquirer from 'inquirer';
import { resetKeylessStatusCache } from '../utils/keyless-status';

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
    // What the bin's exit hook does before a real exit.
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

beforeEach(() => {
  key.value = undefined;
  resetEnvelopeState();
  setTTY(false);
  // The keyless status probe a keyless refusal makes: offline, so it reads as off.
  resetKeylessStatusCache();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the identity gate (no key)', () => {
  it('bind needs a verified email: exit 3, the code, and the one command that fixes it', async () => {
    const r = await run('bind', 'sub-1', 'offer-1', '--attest', '--json');
    expect(r.exitCode).toBe(EXIT.auth);
    expect(r.envelope).toMatchObject({
      ok: false,
      schema: ENVELOPE_SCHEMA,
      command: 'bind',
      error: { code: 'verified_email_required', fix: 'delegance signup' },
      exitCode: 3,
    });
  });

  it('pay needs a verified email', async () => {
    const r = await run('pay', '--json');
    expect(r.envelope?.error?.code).toBe('verified_email_required');
  });

  it('a COI is servicing: api_key_required', async () => {
    const r = await run('coi', 'generate', '--policies', 'p1', '--holder-name', 'Acme GC', '--json');
    expect(r.exitCode).toBe(EXIT.auth);
    expect(r.envelope).toMatchObject({ command: 'coi generate', error: { code: 'api_key_required', fix: 'delegance signup' } });
  });

  it.each([['policy', 'list'], ['claim', 'list'], ['doc', 'list'], ['policy', 'get', 'pol-1']])('%s %s is servicing', async (...argv) => {
    const r = await run(...argv, '--json');
    expect(r.envelope?.error?.code).toBe('api_key_required');
  });

  it('keeps human text off stdout under --json', async () => {
    const r = await run('policy', 'list', '--json');
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(r.stderr).toContain('Needs an API key');
  });
});

describe('no prompt without a terminal', () => {
  it('coi generate names the missing flags and exits 2 instead of hanging', async () => {
    key.value = 'dlg_abcd1234_sk_abcdefghijklmnopqrstuvwxyz012345';
    const r = await run('coi', 'generate', '--json');
    expect(r.exitCode).toBe(EXIT.usage);
    expect(r.envelope?.error).toMatchObject({ code: 'missing_input', missing: ['--policies', '--holder-name'] });
  });

  it('the inquirer guard throws NonInteractiveError naming the flags', () => {
    guardPrompts();
    expect(() => inquirer.prompt([{ type: 'confirm', name: 'confirm', message: 'Sure?', flag: '--force' } as never, { type: 'input', name: 'holderName', message: 'Holder:' }]))
      .toThrow(NonInteractiveError);
    try {
      inquirer.prompt([{ type: 'confirm', name: 'confirm', message: 'Sure?', flag: '--force' } as never, { type: 'input', name: 'holderName', message: 'Holder:' }]);
    } catch (e) {
      expect((e as NonInteractiveError).missing).toEqual(['--force', '--holder-name']);
    }
  });

  it('refuses to prompt under --json even with a terminal', () => {
    setTTY(true);
    beginCommand('auth logout', true);
    guardPrompts();
    expect(() => inquirer.prompt([{ type: 'confirm', name: 'confirm', message: 'Sure?' }])).toThrow(NonInteractiveError);
  });

  it('maps camelCase answers to kebab flags', () => {
    expect(flagFor('holderAddress')).toBe('--holder-address');
    expect(flagFor('first_name')).toBe('--first-name');
  });
});

describe('envelope', () => {
  it('a command with nothing to return still closes with ok and its messages', async () => {
    const r = await run('agent-guide', '--json');
    expect(r.envelope).toMatchObject({ ok: true, command: 'agent-guide', data: { envelopeSchema: ENVELOPE_SCHEMA } });
  });

  // 2026-11-10, CLI e2e on QA: config show printed the bare object, then an
  // envelope with data null, so stdout held two JSON documents.
  it('config show --json prints one envelope carrying the config', async () => {
    const r = await run('config', 'show', '--json');
    expect(r.envelope).toMatchObject({ ok: true, command: 'config show', data: { baseUrl: 'https://portal.example', hasApiKey: false } });
  });

  it('drops empty fields from an error and keeps the exit code', () => {
    expect(errorEnvelope('x', { code: 'usage', message: 'm', missing: [], exitCode: 2 })).toEqual({
      ok: false, schema: ENVELOPE_SCHEMA, command: 'x', error: { code: 'usage', message: 'm' }, exitCode: 2,
    });
  });

  it('prefers a specific error over a bare error line', () => {
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true; }) as never);
    beginCommand('quote start', true);
    recordError({ code: 'error', message: 'Could not start', exitCode: 1 }, false);
    recordError({ code: 'keyless_limit_reached', message: 'cap', exitCode: 4 });
    finalizeEnvelope(4);
    expect(JSON.parse(out).error.code).toBe('keyless_limit_reached');
  });

  it('DELEGANCE_JSON_ENVELOPE=0 prints the bare payload for 0.3.x scripts', async () => {
    vi.stubEnv('DELEGANCE_JSON_ENVELOPE', '0');
    const r = await run('agent-guide', '--json');
    expect(r.envelope).toMatchObject({ envelopeSchema: ENVELOPE_SCHEMA });
    expect(r.envelope.ok).toBeUndefined();
    vi.unstubAllEnvs();
  });
});

describe('parse errors are usage errors', () => {
  it('names the missing flag and exits 2', () => {
    beginCommand('appetite match', true);
    const code = commanderFailure(new CommanderError(1, 'commander.missingMandatoryOptionValue', "error: required option '-s, --state <state>' not specified"));
    expect(code).toBe(EXIT.usage);
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true; }) as never);
    finalizeEnvelope(code);
    expect(JSON.parse(out).error).toMatchObject({ code: 'missing_input', missing: ['--state'] });
  });

  it('help and --version are not failures', () => {
    expect(commanderFailure(new CommanderError(0, 'commander.helpDisplayed', '(outputHelp)'))).toBe(0);
  });

  it('guesses the command from argv before parsing', () => {
    expect(guessCommandFromArgv(['node', 'delegance', 'quote', 'start', '--json'])).toBe('quote start');
  });
});
