import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PoliciesModule } from '../modules/policies';
import { HttpClient } from '../utils/http';
import { ValidationError } from '../types';

const POLICY_ID = '22222222-2222-4222-8222-222222222222';

function createMockHttp() {
  return { request: vi.fn(), requestBytes: vi.fn() };
}

describe('PoliciesModule carrier servicing reads', () => {
  let http: ReturnType<typeof createMockHttp>;
  let policies: PoliciesModule;

  beforeEach(() => {
    http = createMockHttp();
    policies = new PoliciesModule(http as unknown as HttpClient);
  });

  it.each([
    ['getCarrierStatus', 'carrier-status', { status: { code: 'active', label: 'Active' } }],
    ['listCarrierDocuments', 'carrier-documents', { documents: [], downloadAvailable: false }],
    ['getPaymentPlans', 'payment-plans', { currentPlan: null, availablePlans: [] }],
    ['listCarrierPayments', 'payments', { payments: [{ paymentId: 'PAY0001', status: 'Paid' }] }],
  ] as const)('%s reads GET /api/v1/policies/{id}/%s and returns data', async (method, leaf, data) => {
    http.request.mockResolvedValue({ success: true, data, traceId: 't' });
    const out = await (policies as any)[method](POLICY_ID);
    expect(out).toEqual(data);
    expect(http.request).toHaveBeenCalledWith({ method: 'GET', path: `/api/v1/policies/${POLICY_ID}/${leaf}` });
  });

  it('getPaymentReceiptPdf asks for a PDF on the receipt path', async () => {
    const pdf = new TextEncoder().encode('%PDF-1.7 fake');
    http.requestBytes.mockResolvedValue(pdf);
    const bytes = await policies.getPaymentReceiptPdf(POLICY_ID, 'PAY0001');
    expect(bytes).toBe(pdf);
    expect(http.requestBytes).toHaveBeenCalledWith({ path: `/api/v1/policies/${POLICY_ID}/payments/PAY0001/receipt`, accept: 'application/pdf' });
  });

  it('refuses an empty or dot policy id and an unsafe payment id before sending', async () => {
    for (const bad of ['', ' ', '.', '..']) {
      await expect(policies.getCarrierStatus(bad)).rejects.toBeInstanceOf(ValidationError);
      await expect(policies.getPaymentReceiptPdf(bad, 'PAY0001')).rejects.toBeInstanceOf(ValidationError);
    }
    for (const bad of ['', '..', 'a/b', 'a..b', 'K:1,D:2', 'x'.repeat(129)]) {
      await expect(policies.getPaymentReceiptPdf(POLICY_ID, bad)).rejects.toBeInstanceOf(ValidationError);
    }
    expect(http.request).not.toHaveBeenCalled();
    expect(http.requestBytes).not.toHaveBeenCalled();
  });

  it('encodes the policy id as one path segment', async () => {
    http.request.mockResolvedValue({ data: {} });
    await policies.getCarrierStatus('a/b');
    expect(http.request).toHaveBeenCalledWith({ method: 'GET', path: '/api/v1/policies/a%2Fb/carrier-status' });
  });
});
