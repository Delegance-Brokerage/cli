/**
 * The first-run browser login (root preAction) fails the way `delegance login`
 * does: a throw in the device flow ends in the "Authentication failed" error
 * envelope, never a raw stack before the command runs.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('conf', () => {
  class MockConf {
    get() { return undefined; }

    set() {}

    delete() {}

    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});
vi.mock('../utils/first-run-login', () => ({
  beforeKeyedCommand: async (_ctx: unknown, deps: { login: () => Promise<void> }) => deps.login(),
}));
vi.mock('../commands/auth', async (orig) => ({
  ...(await orig<typeof import('../commands/auth')>()),
  loginWithBrowser: async () => { throw new Error('device create failed'); },
}));

import { createProgram } from '../program';
import { finalizeEnvelope, resetEnvelopeState } from '../utils/envelope';

afterEach(() => { vi.restoreAllMocks(); resetEnvelopeState(); });

describe('first-run login errors', () => {
  it('end in the authentication error envelope', async () => {
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out += s; return true; }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let code = 0;
    vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { code = c ?? 0; throw new Error(`exit ${c}`); }) as never);
    const program = createProgram();
    program.exitOverride();
    try {
      await program.parseAsync(['node', 'delegance', 'policy', 'list', '--json']);
    } catch (e) {
      if (!String((e as Error).message).startsWith('exit')) throw e;
      finalizeEnvelope(code);
    }
    expect(code).not.toBe(0);
    const doc = JSON.parse(out);
    expect(doc.ok).toBe(false);
    expect(doc.error.message).toContain('Authentication failed');
  });
});
