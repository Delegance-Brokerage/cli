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

const lic = vi.hoisted(() => ({
  createLicensee: vi.fn(),
  createLicensees: vi.fn(),
  listLicensees: vi.fn(),
  getLicensee: vi.fn(),
  readiness: vi.fn(),
  sendIdentityLink: vi.fn(),
  queueRenewals: vi.fn(),
  getRenewal: vi.fn(),
  approveFee: vi.fn(),
  listReceipts: vi.fn(),
  getReceiptPdf: vi.fn(),
  createWebhook: vi.fn(),
  listWebhooks: vi.fn(),
  deleteWebhook: vi.fn(),
  doctor: vi.fn(),
  listAudit: vi.fn(),
  listAttestationVersions: vi.fn(),
  getPdbLicenses: vi.fn(),
  refreshPdb: vi.fn(),
}));
vi.mock('../utils/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../utils/client')>();
  return { ...real, getClient: () => ({ licensing: lic }) };
});

const key = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('../utils/config', async (orig) => ({
  ...(await orig<typeof import('../utils/config')>()),
  getApiKey: () => key.value,
  getBaseUrl: () => 'https://portal.example',
}));

import { NotFoundError, ValidationError } from '@delegance/sdk';
import { createProgram } from '../program';
import { finalizeEnvelope } from '../utils/envelope';
import { LICENSING_ATTESTATION_DETAIL_VERSION, LICENSING_STATEMENT_VERSION, readLicenseeFile } from '../commands/licensing';
import { STDIO_TOOLS, toolTierMismatches } from '../mcp/tools';
import { CLI_COMMAND_TIERS, STDIO_MCP_TOOL_TIERS } from '../access-tiers';

const LICENSEE_ID = '11111111-1111-4111-8111-111111111111';
const RENEWAL_ID = '22222222-2222-4222-8222-222222222222';
const BATCH_ID = '33333333-3333-4333-8333-333333333333';
const WEBHOOK_ID = '44444444-4444-4444-8444-444444444444';

const licensee = {
  id: LICENSEE_ID,
  mode: 'sandbox',
  externalRef: 'crm-1',
  licenseeType: 'individual',
  firstName: 'Pat',
  lastName: 'Example',
  businessName: null,
  npn: '1234567',
  residentState: 'TX',
  renewStates: ['TX'],
  licenseLines: ['property'],
  contactEmail: null,
  attestation: null,
  consent: null,
  defaultFeeCapCents: null,
  createdAt: '2026-11-05T00:00:00Z',
  updatedAt: '2026-11-05T00:00:00Z',
};

const renewal = {
  id: RENEWAL_ID,
  batchId: BATCH_ID,
  licenseeId: LICENSEE_ID,
  externalRef: 'crm-1',
  mode: 'sandbox',
  status: 'queued',
  step: 'queued',
  states: ['TX'],
  feeCents: null,
  feeCapCents: 50000,
  orderNumber: null,
  receiptUrl: null,
  needsInput: null,
  failure: null,
  createdAt: '2026-11-05T00:00:00Z',
  startedAt: null,
  completedAt: null,
  updatedAt: '2026-11-05T00:00:00Z',
};

let tmp: string;
let stdout: string[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dlg-licensing-'));
  for (const fn of Object.values(lic)) fn.mockReset();
  key.value = undefined;
  stdout = [];
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Run argv against a fresh program; process.exit throws so the run stops there. */
async function run(argv: string[]): Promise<{ exitCode: number | null; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { stdout.push(String(s)); return true; }) as never);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    // What the bin's exit hook does before a real exit.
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
  return { exitCode, out: out.join('\n'), err: err.join('\n') };
}

function envelope(): Record<string, any> {
  const text = stdout.join('');
  return JSON.parse(text);
}

describe('command tree', () => {
  it('registers every licensing command with a servicing tier', () => {
    const paths = Object.keys(CLI_COMMAND_TIERS).filter((p) => p.startsWith('licensing '));
    expect(paths.sort()).toEqual([
      'licensing approve-fee',
      'licensing audit',
      'licensing doctor',
      'licensing licensee add',
      'licensing licensee history',
      'licensing licensee identity-link',
      'licensing licensee list',
      'licensing licensee readiness',
      'licensing licensee show',
      'licensing pdb',
      'licensing receipt',
      'licensing receipts',
      'licensing renew',
      'licensing status',
      'licensing webhook add',
      'licensing webhook list',
      'licensing webhook rm',
    ]);
    for (const p of paths) expect([p, CLI_COMMAND_TIERS[p]]).toEqual([p, 'servicing']);
  });

  it('pins the statement version the server accepts', () => {
    expect(LICENSING_STATEMENT_VERSION).toBe('2026-11-05.v1');
  });

  it('pins the attestation detail version the server accepts', () => {
    expect(LICENSING_ATTESTATION_DETAIL_VERSION).toBe('2026-11-10.v1');
  });
});

describe('licensing licensee add', () => {
  it('creates one licensee from flags and prints the envelope', async () => {
    lic.createLicensee.mockResolvedValue(licensee);
    const r = await run([
      'licensing', 'licensee', 'add', '--type', 'individual', '--npn', '1234567', '--first-name', 'Pat', '--last-name', 'Example',
      '--resident-state', 'tx', '--renew-states', 'tx', 'ok', '--lines', 'property', '--fee-cap', '45000', '--mode', 'sandbox', '--json',
    ]);
    expect(r.exitCode).toBeNull();
    expect(lic.createLicensee).toHaveBeenCalledWith({
      licenseeType: 'individual',
      npn: '1234567',
      firstName: 'Pat',
      lastName: 'Example',
      residentState: 'TX',
      renewStates: ['TX', 'OK'],
      licenseLines: ['property'],
      defaultFeeCapCents: 45000,
      mode: 'sandbox',
    });
    expect(envelope()).toMatchObject({ ok: true, command: 'licensing licensee add', data: { id: LICENSEE_ID } });
  });

  it('sends the designated producer, biographic answers and email consent a renewal screen asks for', async () => {
    lic.createLicensee.mockResolvedValue(licensee);
    const r = await run([
      'licensing', 'licensee', 'add', '--type', 'business', '--npn', '7654321', '--business-name', 'Acme Agency',
      '--drp-first-name', 'Pat', '--drp-last-name', 'Example', '--drp-npn', '1234567',
      '--financial-institution', 'no', '--email-consent', 'yes', '--json',
    ]);
    expect(r.exitCode).toBeNull();
    expect(lic.createLicensee).toHaveBeenCalledWith({
      licenseeType: 'business',
      npn: '7654321',
      businessName: 'Acme Agency',
      designatedProducer: { firstName: 'Pat', lastName: 'Example', npn: '1234567' },
      biographic: { financialInstitutionAffiliated: false },
      communicationsConsent: true,
    });
  });

  it('exits 2 for a partial designated producer or a yes/no flag that is neither', async () => {
    const partial = await run(['licensing', 'licensee', 'add', '--type', 'business', '--npn', '1', '--drp-first-name', 'Pat', '--json']);
    expect(partial.exitCode).toBe(2);
    expect(envelope()).toMatchObject({ ok: false, error: { missing: ['--drp-last-name', '--drp-npn'] } });
    expect((await run(['licensing', 'licensee', 'add', '--type', 'individual', '--npn', '1', '--us-citizen', 'maybe'])).exitCode).toBe(2);
    expect(lic.createLicensee).not.toHaveBeenCalled();
  });

  it('exits 2 naming --type and --npn when they are missing, with no request', async () => {
    const r = await run(['licensing', 'licensee', 'add', '--json']);
    expect(r.exitCode).toBe(2);
    expect(lic.createLicensee).not.toHaveBeenCalled();
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'missing_input', missing: ['--type', '--npn'] }, exitCode: 2 });
  });

  it('exits 2 for an unknown --type or --mode', async () => {
    expect((await run(['licensing', 'licensee', 'add', '--type', 'robot', '--npn', '1'])).exitCode).toBe(2);
    expect((await run(['licensing', 'licensee', 'add', '--type', 'individual', '--npn', '1', '--mode', 'prod'])).exitCode).toBe(2);
    expect(lic.createLicensee).not.toHaveBeenCalled();
  });

  it('--file with an array sends one bulk call with onConflict and fills a missing mode', async () => {
    const file = path.join(tmp, 'licensees.json');
    fs.writeFileSync(file, JSON.stringify([{ licenseeType: 'individual', npn: '1' }, { licenseeType: 'business', npn: '2', mode: 'live' }]));
    lic.createLicensees.mockResolvedValue({ results: [], created: 2, updated: 0, failed: 0 });
    const r = await run(['licensing', 'licensee', 'add', '--file', file, '--mode', 'sandbox', '--on-conflict', 'update', '--json']);
    expect(r.exitCode).toBeNull();
    expect(lic.createLicensees).toHaveBeenCalledWith(
      [{ licenseeType: 'individual', npn: '1', mode: 'sandbox' }, { licenseeType: 'business', npn: '2', mode: 'live' }],
      { onConflict: 'update' },
    );
    expect(envelope().data).toEqual({ results: [], created: 2, updated: 0, failed: 0 });
  });

  it('--file with one object creates one licensee', async () => {
    const file = path.join(tmp, 'one.json');
    fs.writeFileSync(file, JSON.stringify({ licenseeType: 'individual', npn: '1' }));
    lic.createLicensee.mockResolvedValue(licensee);
    await run(['licensing', 'licensee', 'add', '--file', file, '--json']);
    expect(lic.createLicensee).toHaveBeenCalledWith({ licenseeType: 'individual', npn: '1' });
    expect(lic.createLicensees).not.toHaveBeenCalled();
  });

  it('readLicenseeFile reads the bulk shape and refuses a bad file with exit 2', async () => {
    const bulk = path.join(tmp, 'bulk.json');
    fs.writeFileSync(bulk, JSON.stringify({ licensees: [{ licenseeType: 'individual', npn: '1' }], onConflict: 'update' }));
    expect(readLicenseeFile(bulk)).toEqual({ rows: [{ licenseeType: 'individual', npn: '1' }], bulk: true, onConflict: 'update' });

    const bad = path.join(tmp, 'bad.json');
    fs.writeFileSync(bad, '{not json');
    expect((await run(['licensing', 'licensee', 'add', '--file', bad])).exitCode).toBe(2);
    expect((await run(['licensing', 'licensee', 'add', '--file', path.join(tmp, 'none.json')])).exitCode).toBe(2);
    expect(lic.createLicensee).not.toHaveBeenCalled();
  });

  it('a server refusal (forbidden field) exits 2 with invalid_request', async () => {
    lic.createLicensee.mockRejectedValue(new ValidationError('The field "ssn" is not accepted.', undefined, 'trace-1'));
    const r = await run(['licensing', 'licensee', 'add', '--type', 'individual', '--npn', '1', '--json']);
    expect(r.exitCode).toBe(2);
    expect(envelope()).toMatchObject({ ok: false, error: { code: 'invalid_request', traceId: 'trace-1' } });
  });
});

describe('licensing licensee list, show, readiness', () => {
  it('list passes filters and paging', async () => {
    lic.listLicensees.mockResolvedValue({ data: [licensee], hasMore: false, nextCursor: null });
    await run(['licensing', 'licensee', 'list', '--mode', 'live', '--external-ref', 'crm-1', '--limit', '5', '--cursor', 'c1', '--json']);
    expect(lic.listLicensees).toHaveBeenCalledWith({ mode: 'live', externalRef: 'crm-1', limit: 5, cursor: 'c1' });
    expect(envelope().data.data[0].id).toBe(LICENSEE_ID);
  });

  it('show and readiness call the client with the id', async () => {
    lic.getLicensee.mockResolvedValue(licensee);
    await run(['licensing', 'licensee', 'show', LICENSEE_ID, '--json']);
    expect(lic.getLicensee).toHaveBeenCalledWith(LICENSEE_ID);

    stdout = [];
    const readiness = { licenseeId: LICENSEE_ID, ready: false, mode: 'sandbox', blockers: [{ field: 'consent', code: 'consent_missing', message: 'Add consent.' }] };
    lic.readiness.mockResolvedValue(readiness);
    await run(['licensing', 'licensee', 'readiness', LICENSEE_ID, '--json']);
    expect(lic.readiness).toHaveBeenCalledWith(LICENSEE_ID);
    expect(envelope()).toMatchObject({ ok: true, command: 'licensing licensee readiness', data: readiness });
  });

  it('identity-link sends the link and prints only where it went', async () => {
    const sent = { sentAt: '2026-11-10T12:00:00Z', expiresAt: '2026-11-13T12:00:00Z', emailHint: 'p***@example.com' };
    lic.sendIdentityLink.mockResolvedValue(sent);
    await run(['licensing', 'licensee', 'identity-link', LICENSEE_ID, '--json']);
    expect(lic.sendIdentityLink).toHaveBeenCalledWith(LICENSEE_ID);
    expect(envelope()).toMatchObject({ ok: true, command: 'licensing licensee identity-link', data: sent });
  });

  it('a 404 exits 5', async () => {
    lic.getLicensee.mockRejectedValue(new NotFoundError('Licensee not found.'));
    const r = await run(['licensing', 'licensee', 'show', LICENSEE_ID, '--json']);
    expect(r.exitCode).toBe(5);
    expect(envelope().error.code).toBe('not_found');
  });

  it('history pages the attestation versions of one licensee', async () => {
    const page = { data: [{ version: 2, parts: ['attestation', 'signature'], answerSetSha256: 'a'.repeat(64), apiKeyId: null, recordedAt: '2026-11-10T00:00:00Z' }], hasMore: false, nextCursor: null };
    lic.listAttestationVersions.mockResolvedValue(page);
    await run(['licensing', 'licensee', 'history', LICENSEE_ID, '--limit', '5', '--json']);
    expect(lic.listAttestationVersions).toHaveBeenCalledWith(LICENSEE_ID, { limit: 5, cursor: undefined });
    expect(envelope()).toMatchObject({ ok: true, command: 'licensing licensee history', data: page });
  });
});

describe('licensing audit', () => {
  it('passes --after and --limit and returns the page', async () => {
    const page = { data: [{ seq: 4, id: 'e4', type: 'licensee.updated', fields: ['lastName'], apiKeyId: null, createdAt: '2026-11-10T00:00:00Z' }], nextAfter: 4 };
    lic.listAudit.mockResolvedValue(page);
    await run(['licensing', 'audit', '--after', '3', '--limit', '20', '--json']);
    expect(lic.listAudit).toHaveBeenCalledWith({ after: 3, limit: 20 });
    expect(envelope()).toMatchObject({ ok: true, command: 'licensing audit', data: page });
  });

  it('refuses a negative --after with exit 2 and no request', async () => {
    const r = await run(['licensing', 'audit', '--after', '-1', '--json']);
    expect(r.exitCode).toBe(2);
    expect(lic.listAudit).not.toHaveBeenCalled();
  });
});

describe('licensing renew', () => {
  const base = [
    'licensing', 'renew', '--licensee', LICENSEE_ID, '--fee-cap', '50000',
    '--authorized-by-name', 'Pat Example', '--authorized-by-email', 'pat@example.com',
  ];

  it('queues a sandbox batch with the statement version and scenario', async () => {
    lic.queueRenewals.mockResolvedValue({ batchId: BATCH_ID, renewals: [renewal] });
    const r = await run([...base, '--scenario', 'fee_above_cap', '--report-email', 'ops@example.com', '--json']);
    expect(r.exitCode).toBeNull();
    expect(lic.queueRenewals).toHaveBeenCalledWith({
      mode: 'sandbox',
      licenseeIds: [LICENSEE_ID],
      authorization: {
        authorizedByName: 'Pat Example',
        authorizedByEmail: 'pat@example.com',
        feeCapCents: 50000,
        statementVersion: '2026-11-05.v1',
      },
      reportEmails: ['ops@example.com'],
      sandbox: { scenario: 'fee_above_cap' },
    });
    expect(envelope()).toMatchObject({ ok: true, command: 'licensing renew', data: { batchId: BATCH_ID } });
  });

  it('exits 2 naming every missing flag, with no request', async () => {
    const r = await run(['licensing', 'renew', '--json']);
    expect(r.exitCode).toBe(2);
    expect(envelope().error.missing).toEqual(['--licensee', '--fee-cap', '--authorized-by-name', '--authorized-by-email']);
    expect(lic.queueRenewals).not.toHaveBeenCalled();
  });

  it('refuses a bad fee cap, an unknown scenario, or a scenario on live', async () => {
    expect((await run([...base.slice(0, 4), '--fee-cap', '12.5', ...base.slice(6)])).exitCode).toBe(2);
    expect((await run([...base, '--scenario', 'explode'])).exitCode).toBe(2);
    expect((await run([...base, '--mode', 'live', '--scenario', 'complete'])).exitCode).toBe(2);
    expect(lic.queueRenewals).not.toHaveBeenCalled();
  });
});

describe('licensing approve-fee', () => {
  const base = [
    'licensing', 'approve-fee', RENEWAL_ID, '--fee-cap', '60000',
    '--approved-by-name', 'Pat Example', '--approved-by-email', 'pat@example.com',
  ];

  it('raises the cap with only feeCapCents on the wire and echoes the approver', async () => {
    lic.approveFee.mockResolvedValue({ ...renewal, status: 'queued', feeCapCents: 60000 });
    const r = await run([...base, '--json']);
    expect(r.exitCode).toBeNull();
    expect(lic.approveFee).toHaveBeenCalledWith(RENEWAL_ID, 60000);
    expect(envelope()).toMatchObject({
      ok: true,
      command: 'licensing approve-fee',
      data: {
        renewal: { id: RENEWAL_ID, feeCapCents: 60000 },
        approval: { feeCapCents: 60000, approvedByName: 'Pat Example', approvedByEmail: 'pat@example.com' },
      },
    });
  });

  it('prints the approver in human output', async () => {
    lic.approveFee.mockResolvedValue({ ...renewal, feeCapCents: 60000 });
    const r = await run(base);
    expect(r.exitCode).toBeNull();
    expect(`${r.out}\n${r.err}`).toMatch(/Pat Example/);
    expect(`${r.out}\n${r.err}`).toMatch(/pat@example\.com/);
  });

  it('exits 2 naming every missing flag, with no request', async () => {
    const r = await run(['licensing', 'approve-fee', RENEWAL_ID, '--json']);
    expect(r.exitCode).toBe(2);
    expect(envelope().error.missing).toEqual(['--fee-cap', '--approved-by-name', '--approved-by-email']);
    expect(lic.approveFee).not.toHaveBeenCalled();
  });

  it('refuses without both approver flags even with a cap', async () => {
    expect((await run(base.slice(0, 7))).exitCode).toBe(2);
    expect((await run([...base.slice(0, 5), ...base.slice(7)])).exitCode).toBe(2);
    expect(lic.approveFee).not.toHaveBeenCalled();
  });

  it('refuses a cap that is not a positive whole number of cents', async () => {
    expect((await run([...base.slice(0, 4), '12.5', ...base.slice(5)])).exitCode).toBe(2);
    expect((await run([...base.slice(0, 4), '0', ...base.slice(5)])).exitCode).toBe(2);
    expect(lic.approveFee).not.toHaveBeenCalled();
  });
});

describe('licensing status, receipts, receipt', () => {
  it('status reads the renewal', async () => {
    lic.getRenewal.mockResolvedValue(renewal);
    await run(['licensing', 'status', RENEWAL_ID, '--json']);
    expect(lic.getRenewal).toHaveBeenCalledWith(RENEWAL_ID);
    expect(envelope().data.status).toBe('queued');
  });

  it('receipts lists with the mode filter', async () => {
    lic.listReceipts.mockResolvedValue({ data: [], hasMore: false, nextCursor: null });
    await run(['licensing', 'receipts', '--mode', 'sandbox', '--json']);
    expect(lic.listReceipts).toHaveBeenCalledWith({ mode: 'sandbox', limit: undefined, cursor: undefined });
  });

  it('receipt writes the PDF bytes to --out', async () => {
    const pdf = new TextEncoder().encode('%PDF-1.7 fake');
    lic.getReceiptPdf.mockResolvedValue(pdf);
    const out = path.join(tmp, 'r.pdf');
    await run(['licensing', 'receipt', RENEWAL_ID, '--out', out, '--json']);
    expect(lic.getReceiptPdf).toHaveBeenCalledWith(RENEWAL_ID);
    expect(fs.readFileSync(out, 'utf8')).toBe('%PDF-1.7 fake');
    expect(envelope().data).toEqual({ renewalId: RENEWAL_ID, path: out, bytes: pdf.byteLength });
  });

  it('receipt without --out exits 2', async () => {
    expect((await run(['licensing', 'receipt', RENEWAL_ID])).exitCode).toBe(2);
    expect(lic.getReceiptPdf).not.toHaveBeenCalled();
  });
});

describe('licensing webhook', () => {
  it('add sends the url and events and returns the signing key in the envelope', async () => {
    lic.createWebhook.mockResolvedValue({ id: WEBHOOK_ID, url: 'https://hooks.example.com/x', signingKey: 'whsec_xxxxxxxx' });
    await run(['licensing', 'webhook', 'add', 'https://hooks.example.com/x', '--event', 'renewal.completed', 'batch.completed', '--json']);
    expect(lic.createWebhook).toHaveBeenCalledWith({ url: 'https://hooks.example.com/x', events: ['renewal.completed', 'batch.completed'] });
    expect(envelope().data.signingKey).toBe('whsec_xxxxxxxx');
  });

  it('add refuses an unknown event type', async () => {
    expect((await run(['licensing', 'webhook', 'add', 'https://hooks.example.com/x', '--event', 'renewal.exploded'])).exitCode).toBe(2);
    expect(lic.createWebhook).not.toHaveBeenCalled();
  });

  it('list and rm call the client', async () => {
    lic.listWebhooks.mockResolvedValue({ data: [], hasMore: false, nextCursor: null });
    await run(['licensing', 'webhook', 'list', '--json']);
    expect(lic.listWebhooks).toHaveBeenCalled();
    lic.deleteWebhook.mockResolvedValue({ id: WEBHOOK_ID, deleted: true });
    await run(['licensing', 'webhook', 'rm', WEBHOOK_ID, '--json']);
    expect(lic.deleteWebhook).toHaveBeenCalledWith(WEBHOOK_ID);
  });
});

describe('licensing pdb', () => {
  const PDB = {
    npn: '21282686', source: 'nipr_pdb_report', asOf: '2026-11-23T19:45:00Z',
    report: { asOf: '2026-11-23', stale: false, url: 'https://s3.example/signed', expiresAt: '2026-11-23T20:00:00Z' },
    refresh: null,
    licenses: [{ state: 'NY', licenseNumber: 'BR-1905155', licenseType: 'Business Entity', lineOfAuthority: 'Property', expirationDate: '2027-06-30' }],
  };

  it('prints the licenses and the report link, and asks for nothing without --fresh', async () => {
    lic.getPdbLicenses.mockResolvedValue(PDB);
    const r = await run(['licensing', 'pdb', '21282686']);
    expect(r.exitCode).toBeNull();
    expect(lic.getPdbLicenses).toHaveBeenCalledWith('21282686');
    expect(lic.refreshPdb).not.toHaveBeenCalled();
    const printed = `${r.out}\n${stdout.join('')}`;
    expect(printed).toContain('https://s3.example/signed');
    expect(printed).toContain('BR-1905155');
  });

  it('--fresh asks for a refresh first and --json returns both', async () => {
    lic.refreshPdb.mockResolvedValue({ npn: '21282686', refreshRequested: true, requestId: '21282686-2026-12-20', reportAsOf: '2026-11-01' });
    lic.getPdbLicenses.mockResolvedValue({ ...PDB, report: { ...PDB.report, asOf: '2026-11-01', stale: true } });
    await run(['licensing', 'pdb', '21282686', '--fresh', '--json']);
    expect(lic.refreshPdb).toHaveBeenCalledWith('21282686');
    const body = JSON.parse(stdout.join(''));
    expect(body.data ?? body).toMatchObject({ npn: '21282686', report: { stale: true }, refreshRequest: { refreshRequested: true } });
  });
});

describe('licensing pdb, first pull', () => {
  it('--fresh with no report stored yet keeps the accepted request and exits 0', async () => {
    lic.refreshPdb.mockResolvedValue({ npn: '21282686', refreshRequested: true, requestId: '21282686-2026-12-20', reportAsOf: null });
    lic.getPdbLicenses.mockRejectedValue(new NotFoundError('PDB report not found', undefined, 'trace-1'));
    const r = await run(['licensing', 'pdb', '21282686', '--fresh', '--json']);
    expect(r.exitCode).toBeNull();
    const body = JSON.parse(stdout.join(''));
    expect(body.data ?? body).toMatchObject({ npn: '21282686', report: null, licenses: [], refreshRequest: { requestId: '21282686-2026-12-20' } });
  });
});

describe('licensing doctor', () => {
  const report = (verdict: 'pass' | 'fail') => ({
    verdict,
    runId: 'r1',
    startedAt: '',
    finishedAt: '',
    ids: { licenseeIds: [], batchId: null, renewalIds: [], webhookId: null },
    checks: [{ id: 'queue', title: 'Queue one sandbox batch with report email off', status: verdict, detail: 'batch b1, report off' }],
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  it('runs the SDK doctor with no webhook by default and prints the report in the envelope', async () => {
    lic.doctor.mockResolvedValue(report('pass'));
    const r = await run(['licensing', 'doctor', '--json']);
    expect(r.exitCode).toBeNull();
    expect(lic.doctor).toHaveBeenCalledWith({ timeoutMs: 300_000, keep: false });
    expect(envelope().data.verdict).toBe('pass');
  });

  it('passes --webhook-url through and exits 1 when a check fails', async () => {
    lic.doctor.mockResolvedValue(report('fail'));
    await run(['licensing', 'doctor', '--webhook-url', 'https://hooks.example.com/x', '--timeout-sec', '60', '--json']);
    expect(lic.doctor).toHaveBeenCalledWith({ webhook: { url: 'https://hooks.example.com/x' }, timeoutMs: 60_000, keep: false });
    expect(process.exitCode).toBe(1);
  });

  it('refuses --listen without --webhook-url, and a non-https URL, before calling the API', async () => {
    expect((await run(['licensing', 'doctor', '--listen', '8787'])).exitCode).toBe(2);
    expect((await run(['licensing', 'doctor', '--webhook-url', 'http://hooks.example.com/x'])).exitCode).toBe(2);
    expect(lic.doctor).not.toHaveBeenCalled();
  });
});

describe('stdio MCP licensing tools', () => {
  const names = [
    'licensing_create_licensee',
    'licensing_check_readiness',
    'licensing_queue_renewals',
    'licensing_get_renewal',
    'licensing_approve_fee',
    'licensing_list_receipts',
    'licensing_list_audit',
    'licensing_list_attestation_versions',
    'licensing_get_pdb',
    'licensing_doctor',
  ];
  const tool = (n: string) => STDIO_TOOLS.find((t) => t.name === n)!;

  it('serves the nine tools at the servicing tier with no drift', () => {
    for (const n of names) {
      expect([n, tool(n)?.tier, STDIO_MCP_TOOL_TIERS[n]]).toEqual([n, 'servicing', 'servicing']);
      expect(tool(n).description).toMatch(/Never send SSNs, FEINs.*passwords.*card/);
    }
    expect(toolTierMismatches()).toEqual([]);
  });

  it('answers api_key_required without a key', async () => {
    // The keyless status probe the refusal makes; any failure reads as off.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    for (const n of names) {
      const res = await tool(n).run({});
      expect(res).toMatchObject({ isError: true, structuredContent: { error: { code: 'api_key_required' } } });
    }
  });

  it('licensing_queue_renewals posts the batch with the statement version', async () => {
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ success: true, data: { batchId: BATCH_ID, renewals: [] }, traceId: 't' }), { status: 201 });
    }));
    const res = await tool('licensing_queue_renewals').run({
      licensee_ids: [LICENSEE_ID],
      fee_cap_cents: 50000,
      authorized_by_name: 'Pat Example',
      authorized_by_email: 'pat@example.com',
      scenario: 'complete',
    });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toEqual({ batchId: BATCH_ID, renewals: [] });
    expect(calls[0].url).toBe('https://portal.example/api/v1/licensing/renewals');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      mode: 'sandbox',
      licenseeIds: [LICENSEE_ID],
      authorization: { authorizedByName: 'Pat Example', authorizedByEmail: 'pat@example.com', feeCapCents: 50000, statementVersion: '2026-11-05.v1' },
      sandbox: { scenario: 'complete' },
    });
    expect((calls[0].init.headers as Record<string, string>)['Idempotency-Key']).toBeTruthy();
  });

  it('licensing_approve_fee requires the approver, says to ask first, and sends only the cap', async () => {
    const t = tool('licensing_approve_fee');
    expect((t.inputSchema as { required: string[] }).required.sort()).toEqual(['approved_by_email', 'approved_by_name', 'fee_cap_cents', 'renewal_id']);
    expect(t.description).toMatch(/explicitly approve/i);
    expect(t.description).toMatch(/never invent/i);

    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ success: true, data: { ...renewal, feeCapCents: 60000 }, traceId: 't' }), { status: 200 });
    }));
    const missing = await t.run({ renewal_id: RENEWAL_ID, fee_cap_cents: 60000 });
    expect(missing).toMatchObject({ isError: true, structuredContent: { error: { code: 'approver_required' } } });
    expect(calls).toHaveLength(0);

    const res = await t.run({ renewal_id: RENEWAL_ID, fee_cap_cents: 60000, approved_by_name: 'Pat Example', approved_by_email: 'pat@example.com' });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({
      renewal: { id: RENEWAL_ID, feeCapCents: 60000 },
      approval: { feeCapCents: 60000, approvedByName: 'Pat Example', approvedByEmail: 'pat@example.com' },
    });
    expect(calls[0].url).toBe(`https://portal.example/api/v1/licensing/renewals/${RENEWAL_ID}/approve-fee`);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ feeCapCents: 60000 });
  });

  it('licensing_create_licensee maps snake_case input and reports a refused field by path', async () => {
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const calls: Array<{ init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      calls.push({ init });
      return new Response(JSON.stringify({ error: 'Bad Request', code: 'forbidden_field', reason: 'forbidden_field', field: 'consent.ssn', message: 'The field "consent.ssn" is not accepted.', traceId: 't-2' }), { status: 400 });
    }));
    const res = await tool('licensing_create_licensee').run({ licensee_type: 'individual', npn: '1234567', first_name: 'Pat', resident_state: 'TX', consent: { ssn: 'x' } });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ licenseeType: 'individual', npn: '1234567', firstName: 'Pat', residentState: 'TX', consent: { ssn: 'x' } });
    expect(res).toMatchObject({ isError: true, structuredContent: { error: { code: 'forbidden_field', status: 400, field: 'consent.ssn', traceId: 't-2' } } });
  });

  it('licensing_create_licensee maps the designated producer, biographic answers and email consent', async () => {
    key.value = 'dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    const calls: Array<{ init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      calls.push({ init });
      return new Response(JSON.stringify({ success: true, data: { id: LICENSEE_ID }, traceId: 't' }), { status: 201 });
    }));
    await tool('licensing_create_licensee').run({
      licensee_type: 'business',
      npn: '7654321',
      designated_producer: { firstName: 'Pat', lastName: 'Example', npn: '1234567' },
      financial_institution_affiliated: false,
      communications_consent: true,
    });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      licenseeType: 'business',
      npn: '7654321',
      designatedProducer: { firstName: 'Pat', lastName: 'Example', npn: '1234567' },
      biographic: { financialInstitutionAffiliated: false },
      communicationsConsent: true,
    });
    expect(tool('licensing_create_licensee').description).toMatch(/Never send SSNs/);
  });
});
