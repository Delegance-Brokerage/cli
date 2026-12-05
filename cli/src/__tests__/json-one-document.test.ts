/**
 * --json prints exactly ONE envelope and nothing else, for the commands that
 * used to print a second document or a bare line beside it: `config show`
 * (two documents), `config get` (a plain line beside an empty envelope),
 * `ask` (the answer as text beside `data: null`) and `ask query` (the parent
 * `ask` took --json, so it printed text only).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
  getApiKey: () => 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  getBaseUrl: () => 'https://portal.example',
  migrateLegacyConfigKey: () => 'none',
}));

const ask = vi.hoisted(() => vi.fn());
vi.mock('../utils/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../utils/client')>();
  return { ...real, getClient: () => ({ chat: { ask } }) };
});

import { createProgram } from '../program';
import { ENVELOPE_SCHEMA, finalizeEnvelope, resetEnvelopeState } from '../utils/envelope';

async function stdoutOf(...argv: string[]): Promise<string> {
  let stdout = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { stdout += String(s); return true; }) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { stdout += `${a.join(' ')}\n`; });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    finalizeEnvelope(code ?? 0);
    throw new Error(`exit:${code}`);
  }) as never);
  const program = createProgram();
  // The bin's postAction hook closes the envelope; createProgram wires it.
  try {
    await program.parseAsync(['node', 'delegance', ...argv]);
  } catch (e) {
    if (!/^exit:/.test((e as Error).message)) throw e;
  }
  return stdout;
}

/** The whole of stdout must parse as one JSON value. */
function oneDocument(stdout: string): any {
  return JSON.parse(stdout);
}

const ANSWER = { response: 'Your GL policy has a $1,000,000 per-occurrence limit.', conversationId: 'conv-1', sources: [] };

beforeEach(() => {
  resetEnvelopeState();
  ask.mockReset();
  ask.mockResolvedValue(ANSWER);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('--json is one document', () => {
  it('config show: the configuration inside the envelope', async () => {
    const doc = oneDocument(await stdoutOf('config', 'show', '--json'));
    expect(doc).toMatchObject({ ok: true, schema: ENVELOPE_SCHEMA, command: 'config show', data: { baseUrl: 'https://portal.example', hasApiKey: true } });
  });

  it('config get: the key and its value inside the envelope', async () => {
    const doc = oneDocument(await stdoutOf('config', 'get', 'baseUrl', '--json'));
    expect(doc).toMatchObject({ ok: true, command: 'config get', data: { key: 'baseUrl', value: 'https://portal.example' } });
  });

  it('config get on an unset key: value null, still one document', async () => {
    const doc = oneDocument(await stdoutOf('config', 'get', 'defaultCompany', '--json'));
    expect(doc).toMatchObject({ ok: true, data: { key: 'defaultCompany', value: null } });
  });

  it('ask query: the answer inside the envelope though the parent ask also declares --json', async () => {
    const doc = oneDocument(await stdoutOf('ask', 'query', 'What is our GL limit?', '--json'));
    expect(doc).toMatchObject({ ok: true, command: 'ask query', data: ANSWER });
  });

  it('ask: the answer inside the envelope, no text beside it', async () => {
    const doc = oneDocument(await stdoutOf('ask', 'What is our GL limit?', '--json'));
    expect(doc).toMatchObject({ ok: true, command: 'ask', data: ANSWER });
  });

  it('without --json, ask still prints the answer for a person', async () => {
    const out = await stdoutOf('ask', 'What is our GL limit?');
    expect(out).toContain('$1,000,000');
    expect(() => JSON.parse(out)).toThrow();
  });
});
