import { describe, it, expect, vi } from 'vitest';

// A browser bundle has no Node `crypto` module: the actions module must not need it.
vi.mock('crypto', () => ({ randomUUID: () => { throw new Error('node:crypto is not available in a browser build'); } }));
import { ActionsModule, ACTION_NAMES, WRITE_ACTIONS } from '../modules/actions';
import type { HttpClient } from '../utils/http';

function mockHttp(): HttpClient {
  return { request: vi.fn().mockResolvedValue({ data: { action: 'x', result: { ok: 1 }, text: 'done' } }), uploadFile: vi.fn() } as unknown as HttpClient;
}

describe('ActionsModule', () => {
  it('posts the arguments to /api/v1/actions/{name} and returns data', async () => {
    const http = mockHttp();
    const r = await new ActionsModule(http).run('list_org_members', { include_pending: true });
    expect(http.request).toHaveBeenCalledWith({ method: 'POST', path: '/api/v1/actions/list_org_members', body: { arguments: { include_pending: true } } });
    expect(r).toEqual({ action: 'x', result: { ok: 1 }, text: 'done' });
  });

  it('sends an Idempotency-Key for a write action, and none for a read', async () => {
    const http = mockHttp();
    const mod = new ActionsModule(http);
    await mod.run('invite_org_member', { email: 'a@example.com' });
    await mod.run('list_org_members', {});
    await mod.run('list_org_members', {}, { idempotencyKey: 'mine' });
    const calls = (http.request as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0].headers);
    expect(calls[0]['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1]).toBeUndefined();
    expect(calls[2]).toEqual({ 'Idempotency-Key': 'mine' });
    for (const w of WRITE_ACTIONS) expect(ACTION_NAMES as readonly string[]).toContain(w);
  });

  it('marks a keyed call idempotent so the client may resend it with the same key, and leaves an unkeyed read alone', async () => {
    const http = mockHttp();
    const mod = new ActionsModule(http);
    await mod.run('invite_org_member', { email: 'a@example.com' });
    await mod.run('list_org_members', {});
    const opts = (http.request as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(opts[0].idempotent).toBe(true);
    expect(opts[1].idempotent).toBeUndefined();
  });

  it('encodes the action name', async () => {
    const http = mockHttp();
    await new ActionsModule(http).run('../keys', {});
    expect((http.request as ReturnType<typeof vi.fn>).mock.calls[0][0].path).toBe('/api/v1/actions/..%2Fkeys');
  });

  it('every named method calls an action in ACTION_NAMES', async () => {
    const http = mockHttp();
    const mod = new ActionsModule(http);
    const methods = Object.getOwnPropertyNames(ActionsModule.prototype).filter((m) => m !== 'constructor' && m !== 'run');
    const called = new Set<string>();
    for (const m of methods) {
      (http.request as ReturnType<typeof vi.fn>).mockClear();
      await (mod as unknown as Record<string, (a: unknown) => Promise<unknown>>)[m]({});
      const path = (http.request as ReturnType<typeof vi.fn>).mock.calls[0][0].path as string;
      const name = path.split('/').pop() as string;
      expect(ACTION_NAMES as readonly string[]).toContain(name);
      called.add(name);
    }
    // One named method per action.
    expect([...called].sort()).toEqual([...ACTION_NAMES].sort());
  });
});
