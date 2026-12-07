import { describe, it, expect, vi, afterEach } from 'vitest';

// Node 18 runs without a global Web Crypto unless a flag turns it on.
import { ActionsModule } from '../modules/actions';
import type { HttpClient } from '../utils/http';

function mockHttp(): HttpClient {
  return { request: vi.fn().mockResolvedValue({ data: { action: 'x', result: {}, text: 'done' } }), uploadFile: vi.fn() } as unknown as HttpClient;
}

describe('ActionsModule on Node 18 (no globalThis.crypto)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a named write method still sends an Idempotency-Key, from Node\'s own crypto', async () => {
    vi.stubGlobal('crypto', undefined);
    expect((globalThis as { crypto?: unknown }).crypto).toBeUndefined();
    const http = mockHttp();
    await new ActionsModule(http).inviteTeammate({ email: 'a@example.com' });
    const headers = (http.request as ReturnType<typeof vi.fn>).mock.calls[0][0].headers;
    expect(headers['Idempotency-Key']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
