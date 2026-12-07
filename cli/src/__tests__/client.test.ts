import { describe, it, expect, vi } from 'vitest';

import {
  AuthenticationError,
  DeleganceError,
  ForbiddenError,
  NotFoundError,
  NotImplementedError,
  OutcomeUnknownError,
  RateLimitError,
  ValidationError,
} from '@delegance/sdk';
import { cliClientHeaders, describeApiError, failWith, getClient, PORTAL_URL } from '../utils/client';
import { reportUncaughtError } from '../support';
import { errorTailLines, printErrorTail } from '../utils/render-error';
import { KeylessApiError } from '../utils/keyless';
import { noteTraceId } from '../utils/last-command';

vi.mock('../utils/last-command', () => ({ noteTraceId: vi.fn() }));
import * as output from '../utils/output';

vi.mock('conf', () => {
  class MockConf {
    get() { return undefined; }

    set() {}

    delete() {}

    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});

vi.mock('../utils/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/config')>()),
  getApiKey: () => undefined,
}));

describe('getClient with no credentials', () => {
  it('exits 3 (needs a key) with signup and login hints, not a stack trace', () => {
    const errorSpy = vi.spyOn(output, 'error').mockImplementation(() => {});
    const infoSpy = vi.spyOn(output, 'info').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    try {
      expect(() => getClient()).toThrow('exit 3');
      expect(errorSpy).toHaveBeenCalledWith('Needs an API key');
      const hints = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(hints).toContain('delegance signup');
      expect(hints).toContain('Run "delegance login" to sign in with your browser, or set DELEGANCE_API_KEY.');
    } finally {
      errorSpy.mockRestore();
      infoSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });
});

describe('describeApiError', () => {
  it('points a 501 at the portal and keeps the server message; the trace prints on its own line', () => {
    const err = new NotImplementedError('Quote submission is not currently available.', 'tr-1');
    const out = describeApiError(err);
    expect(out.message).toBe('Quote submission is not currently available.');
    expect(out.hint).toContain(PORTAL_URL);
    expect(errorTailLines(err)[0]).toBe('Trace: tr-1');
  });

  it('says plainly when a request never reached Delegance: the connection failed before sending', () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) });
    const lines = errorTailLines(refused);
    expect(lines[0]).toBe('No trace id: the request did not reach Delegance.');
    expect(lines[1]).toMatch(/feedback .*--include-last/);
    const dns = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) });
    expect(errorTailLines(dns)[0]).toBe('No trace id: the request did not reach Delegance.');
  });

  it('never claims a request missed Delegance from a missing trace id alone', () => {
    // A connection reset after the server acted looks the same as no trace.
    expect(errorTailLines(new TypeError('fetch failed'))[0])
      .toBe('No trace id: no answer came back, so the request may have reached Delegance.');
    const reset = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('socket'), { code: 'ECONNRESET' }) });
    expect(errorTailLines(reset)[0]).toBe('No trace id: no answer came back, so the request may have reached Delegance.');
  });

  it('keeps an unknown write outcome unknown even when its last retry was refused before sending', () => {
    const refused = Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
    const err = new OutcomeUnknownError('POST /v1/quotes: the connection failed', 'POST', '/v1/quotes', false, refused);
    expect(errorTailLines(err)[0]).toBe('No trace id: no answer came back, so the request may have reached Delegance.');
  });

  it('does not claim a request missed Delegance when an HTTP error came back without a trace id', () => {
    expect(errorTailLines(new DeleganceError('boom', 500))[0]).toBe('No trace id: Delegance answered without one.');
    expect(errorTailLines(new KeylessApiError(429, { code: 'rate_limited' }))[0]).toBe('No trace id: Delegance answered without one.');
    // A write timeout may have run: the tail must not say it never arrived.
    expect(errorTailLines(new OutcomeUnknownError('POST /v1/quotes: no response', 'POST', '/v1/quotes', true))[0])
      .toBe('No trace id: no answer came back, so the request may have reached Delegance.');
    expect(errorTailLines(new KeylessApiError(400, { code: 'x', traceId: 'tr-k' }))[0]).toBe('Trace: tr-k');
  });

  it('records the trace id on the last command when it prints the tail (a 422 never reaches failWith)', () => {
    const err = new DeleganceError('Some answers need fixing', 422, 'trace-422-abcdef');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      printErrorTail(err);
      expect(noteTraceId).toHaveBeenCalledWith('trace-422-abcdef');
    } finally {
      spy.mockRestore();
    }
  });

  it('names the CLI first in its User-Agent so the server can tell it from a bare SDK', () => {
    expect(cliClientHeaders()['User-Agent']).toMatch(/^delegance-cli\/\d+\.\d+\.\d+ delegance-sdk\/\d+\.\d+\.\d+ \(node /);
  });

  it('explains a 403 as a missing scope', () => {
    expect(describeApiError(new ForbiddenError('Write scope required')).hint).toMatch(/scope/);
  });

  it('suggests re-authenticating on 401', () => {
    expect(describeApiError(new AuthenticationError('Invalid API key')).hint).toMatch(/auth status/);
  });

  it('includes Retry-After on 429', () => {
    expect(describeApiError(new RateLimitError('Slow down', 30)).hint).toBe('Rate limited. Retry in 30s.');
  });

  it('passes other SDK errors through; the trace id goes to the tail', () => {
    const err = new DeleganceError('boom', 500, 'tr-9');
    expect(describeApiError(err).message).toBe('boom');
    expect(errorTailLines(err)[0]).toBe('Trace: tr-9');
  });

  it('handles a non-Error throw', () => {
    expect(describeApiError('weird').message).toBe('weird');
  });
});

describe('support line on unexpected errors', () => {
  const SUPPORT = 'Need help? Email support@delegancebrokerage.com or run "delegance feedback".';

  it.each([
    ['a 500', new DeleganceError('boom', 500)],
    ['a 503', new DeleganceError('down', 503)],
    ['a network failure on a read', new TypeError('fetch failed')],
    ['a write with no response', new OutcomeUnknownError('POST /v1/coi: no response', 'POST', '/v1/coi', true)],
    ['a non-Error throw', 'weird'],
  ])('names support on %s', (_label, err) => {
    expect(describeApiError(err).support).toBe(SUPPORT);
  });

  it.each([
    ['a 400', new ValidationError('bad field')],
    ['a 401', new AuthenticationError('Invalid API key')],
    ['a 403', new ForbiddenError('Write scope required')],
    ['a 404', new NotFoundError('No such policy')],
    ['a 429', new RateLimitError('Slow down', 30)],
    ['a 501', new NotImplementedError('Not yet')],
  ])('leaves it off %s, which carries its own fix', (_label, err) => {
    expect(describeApiError(err).support).toBeUndefined();
  });

  it('failWith prints it on stderr, apart from stdout', () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    try {
      expect(() => failWith('API error', new DeleganceError('boom', 502, 'tr-3'))).toThrow('exit 1');
      expect(stderr.mock.calls.map((c) => String(c[0]))).toContain(SUPPORT);
      expect(stdout.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('support@');
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
      exitSpy.mockRestore();
    }
  });

  it('failWith exits 130 without a message when a command catches a prompt cancel', () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    try {
      const cancel = Object.assign(new Error('User force closed the prompt with SIGINT'), { name: 'ExitPromptError' });
      expect(() => failWith('API error', cancel)).toThrow('exit 130');
      expect(stderr).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
      exitSpy.mockRestore();
    }
  });
});

describe('reportUncaughtError', () => {
  it('prints the message and the support line, and exits 1', () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(reportUncaughtError(new Error('kaboom'), {})).toBe(1);
      const lines = stderr.mock.calls.map((c) => String(c[0])).join('\n');
      expect(lines).toContain('kaboom');
      expect(lines).toContain('support@delegancebrokerage.com');
      expect(lines).not.toContain('at ');
    } finally {
      stderr.mockRestore();
    }
  });

  it('exits 130 without a message on Ctrl+C in a prompt', () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(reportUncaughtError(new Error('User force closed the prompt with SIGINT'), {})).toBe(130);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });
});
