import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { InstantQuotesModule } from '../modules/instant-quotes';
import { HttpClient } from '../utils/http';
import { OutcomeUnknownError } from '../types';

// The instant session and submit routes answer synchronously after a carrier
// fan-out: 20 to 35 s is normal on QA (run 20261208T000507-fast-3cf4f4, BOP
// submit 32.7 s on the api surface). A 30 s client cut-off failed a submit the
// server was still filing.

/** A fetch that never answers on its own and rejects once the SDK aborts it. */
function hangUntilAborted() {
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  })));
}

const submitInput = { submissionId: 's1', sessionVersion: 'v1', answers: { q1: 'no' } };
const moduleWith = (timeout?: number) => new InstantQuotesModule(
  new HttpClient({ apiKey: 'dlg_k', baseUrl: 'http://api.test', retries: 0, ...(timeout ? { timeout } : {}) }),
);

/** Settles `p` into a readable state without an unhandled rejection. */
function track(p: Promise<unknown>) {
  const state: { settled: boolean; error?: unknown } = { settled: false };
  p.then(() => { state.settled = true; }, (e) => { state.settled = true; state.error = e; });
  return state;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('instant quote calls outlast the 30 s default', () => {
  it('keeps a submit open past 30 s and gives up only after 240 s', async () => {
    hangUntilAborted();
    const state = track(moduleWith().submit(submitInput));
    await vi.advanceTimersByTimeAsync(35_000);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(205_001);
    expect(state.settled).toBe(true);
    expect(state.error).toBeInstanceOf(OutcomeUnknownError);
    expect((state.error as Error).message).toContain('no response within 240000 ms');
  });

  it('keeps a session start open past 30 s', async () => {
    hangUntilAborted();
    const state = track(moduleWith().start(['bop']));
    await vi.advanceTimersByTimeAsync(35_000);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(205_001);
    expect(state.settled).toBe(true);
  });

  it('keeps a longer client timeout the caller set', async () => {
    hangUntilAborted();
    const state = track(moduleWith(600_000).submit(submitInput));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(300_001);
    expect((state.error as Error).message).toContain('no response within 600000 ms');
  });
});
