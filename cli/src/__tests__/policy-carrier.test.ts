import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// config.ts builds a Conf store at import time; keep it off the real disk.
vi.mock('conf', () => {
  class MockConf {
    get() { return undefined; }

    set() {}

    delete() {}

    get path() { return '/tmp/delegance-test-config.json'; }
  }
  return { default: MockConf };
});

const pol = vi.hoisted(() => ({
  getCarrierStatus: vi.fn(),
  listCarrierDocuments: vi.fn(),
  getPaymentPlans: vi.fn(),
  listCarrierPayments: vi.fn(),
  getPaymentReceiptPdf: vi.fn(),
}));
vi.mock('../utils/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../utils/client')>();
  return { ...real, getClient: () => ({ policies: pol }) };
});

import { DeleganceError, NotFoundError } from '@delegance/sdk';
import { createProgram } from '../program';
import { finalizeEnvelope } from '../utils/envelope';
import { CLI_COMMAND_TIERS } from '../access-tiers';

const POLICY_ID = '22222222-2222-4222-8222-222222222222';

let tmp: string;
let stdout: string[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-policy-carrier-'));
  for (const fn of Object.values(pol)) fn.mockReset();
  stdout = [];
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function run(argv: string[]): Promise<{ exitCode: number | null; out: string }> {
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { stdout.push(String(s)); return true; }) as never);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    finalizeEnvelope(code ?? 0);
    throw new Error(`exit:${code}`);
  }) as never);
  let exitCode: number | null = null;
  try {
    await createProgram().parseAsync(['node', 'delegance', ...argv]);
  } catch (e) {
    const m = /^exit:(\d+)$/.exec((e as Error).message);
    if (!m) throw e;
    exitCode = Number(m[1]);
  }
  return { exitCode, out: out.join('\n') };
}

const envelope = (): Record<string, any> => JSON.parse(stdout.join(''));

describe('policy carrier servicing commands', () => {
  it('tiers the payment reads as identity and the rest as servicing', () => {
    expect(CLI_COMMAND_TIERS['policy payments']).toBe('identity');
    expect(CLI_COMMAND_TIERS['policy receipt']).toBe('identity');
    for (const c of ['policy carrier-status', 'policy carrier-documents', 'policy payment-plans']) expect([c, CLI_COMMAND_TIERS[c]]).toEqual([c, 'servicing']);
  });

  it('carrier-status prints the plain status and returns the envelope under --json', async () => {
    const status = { carrierName: 'Example Carrier', policyNumber: 'P-1', status: { code: 'active', label: 'Active' }, effectiveDate: '2026-01-01', expirationDate: '2027-01-01', cancelDate: null, reinstatementDate: null, checkedAt: '2026-11-12T00:00:00Z' };
    pol.getCarrierStatus.mockResolvedValue(status);
    await run(['policy', 'carrier-status', POLICY_ID, '--json']);
    expect(pol.getCarrierStatus).toHaveBeenCalledWith(POLICY_ID);
    expect(envelope()).toMatchObject({ ok: true, command: 'policy carrier-status', data: status });

    stdout = [];
    const human = await run(['policy', 'carrier-status', POLICY_ID]);
    expect(human.out).toContain('Active');
  });

  it('carrier-documents, payment-plans and payments return their data', async () => {
    pol.listCarrierDocuments.mockResolvedValue({ carrierName: 'X', policyNumber: 'P-1', documents: [{ documentId: 'D1', documentType: 'Policy', createdOn: null }], downloadAvailable: false, note: 'n' });
    await run(['policy', 'carrier-documents', POLICY_ID, '--json']);
    expect(envelope().data.documents).toHaveLength(1);

    stdout = [];
    pol.getPaymentPlans.mockResolvedValue({ carrierName: 'X', policyNumber: 'P-1', currentPlan: { description: 'Annual' }, availablePlans: [], note: null });
    await run(['policy', 'payment-plans', POLICY_ID, '--json']);
    expect(envelope().data.currentPlan.description).toBe('Annual');

    stdout = [];
    pol.listCarrierPayments.mockResolvedValue({ carrierName: 'X', policyNumber: 'P-1', payments: [{ paymentId: 'PAY0001', status: 'Paid' }] });
    await run(['policy', 'payments', POLICY_ID, '--json']);
    expect(envelope()).toMatchObject({ ok: true, command: 'policy payments', data: { payments: [{ paymentId: 'PAY0001', status: 'Paid' }] } });
  });

  it('receipt writes the PDF to --out', async () => {
    const pdf = new TextEncoder().encode('%PDF-1.7 fake');
    pol.getPaymentReceiptPdf.mockResolvedValue(pdf);
    const out = path.join(tmp, 'r.pdf');
    await run(['policy', 'receipt', POLICY_ID, 'PAY0001', '--out', out, '--json']);
    expect(pol.getPaymentReceiptPdf).toHaveBeenCalledWith(POLICY_ID, 'PAY0001');
    expect(fs.readFileSync(out, 'utf8')).toBe('%PDF-1.7 fake');
    expect(envelope().data).toEqual({ policyId: POLICY_ID, paymentId: 'PAY0001', path: out, bytes: pdf.byteLength });
  });

  it('receipt refuses an unsafe payment id with exit 2 and no call', async () => {
    expect((await run(['policy', 'receipt', POLICY_ID, '../x', '--json'])).exitCode).toBe(2);
    expect(pol.getPaymentReceiptPdf).not.toHaveBeenCalled();
  });

  it('a policy no carrier services exits 5; no carrier connection exits 6', async () => {
    pol.getCarrierStatus.mockRejectedValue(new NotFoundError('This policy is not serviced through a direct carrier connection.'));
    expect((await run(['policy', 'carrier-status', POLICY_ID, '--json'])).exitCode).toBe(5);
    expect(envelope().error.code).toBe('not_found');

    stdout = [];
    pol.listCarrierPayments.mockRejectedValue(new DeleganceError('The carrier connection is not available right now.', 503));
    expect((await run(['policy', 'payments', POLICY_ID, '--json'])).exitCode).toBe(6);
  });
});
