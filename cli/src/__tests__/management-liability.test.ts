import { describe, expect, it } from 'vitest';
import type { CarrierQuote } from '@delegance/sdk';
import { mlCoverageId, parseCoverages, partTableRows, sortQuoteRows } from '../commerce/questions';
import { DEMO_STATUS, demoKind, demoScenario } from '../commerce/demo';

describe('management liability coverage aliases', () => {
  it('maps ml to the package and each part to its own line', () => {
    expect(parseCoverages('ml')).toEqual(['management_liability']);
    expect(parseCoverages('dno,d&o,do')).toEqual(['executive_liability']);
    expect(parseCoverages('epl, EPLI')).toEqual(['employment_practices']);
    expect(parseCoverages('fiduciary,crime')).toEqual(['fiduciary_liability', 'crime']);
  });

  it('leaves the existing aliases alone', () => {
    expect(parseCoverages('gl,wc,cyber')).toEqual(['general_liability', 'workers_comp', 'cyber']);
  });

  it('maps only ML aliases on the keyless path (other names go as typed)', () => {
    expect(mlCoverageId('ML')).toBe('management_liability');
    expect(mlCoverageId('dno')).toBe('executive_liability');
    expect(mlCoverageId('gl')).toBe('gl');
  });
});

const zspQuote = (over: Partial<CarrierQuote> = {}): CarrierQuote => ({
  opportunityId: 'opp-zsp',
  carrierId: 'cowbell_zsp',
  carrierName: 'Zurich Select Plus (Cowbell)',
  coverage: 'management_liability',
  state: 'QUOTED',
  marketStatus: 'quote',
  premium: 5108,
  quoteNumber: 'QCB-ZSP-F54YOMPC',
  bindable: false,
  parts: [
    { part: 'ZSP_DNO', label: 'D&O', limit: 1_000_000, retention: 0, premium: 750 },
    { part: 'ZSP_EPL', label: 'EPL', limit: 1_000_000, retention: 2500, premium: 2194 },
    { part: 'ZSP_FIDUCIARY', label: 'Fiduciary', limit: 1_000_000, retention: 0, premium: 526 },
    { part: 'ZSP_CRIME', label: 'Crime', limit: 1_000_000, retention: 5000, premium: 1638 },
  ],
  ...over,
});

describe('per-part quote table', () => {
  it('prints one row per part with limit, retention and premium, then the total', () => {
    const [row] = sortQuoteRows([zspQuote()]);
    expect(partTableRows(row)).toEqual([
      ['D&O', '$1,000,000', 'None', '$750'],
      ['EPL', '$1,000,000', '$2,500', '$2,194'],
      ['Fiduciary', '$1,000,000', 'None', '$526'],
      ['Crime', '$1,000,000', '$5,000', '$1,638'],
      ['Total', '', '', '$5,108'],
    ]);
  });

  it('prints nothing for a single-line quote', () => {
    const [row] = sortQuoteRows([DEMO_STATUS.carrierQuotes[0]]);
    expect(row.parts).toEqual([]);
    expect(partTableRows(row)).toEqual([]);
  });

  it('shows a dash for a part the carrier did not price', () => {
    const [row] = sortQuoteRows([zspQuote({ premium: null, parts: [{ part: 'ZSP_DNO', label: 'D&O', limit: null, retention: null, premium: null }] })]);
    expect(partTableRows(row)).toEqual([['D&O', '-', '-', '-'], ['Total', '', '', '-']]);
  });

  it('carries the carrier-referred message to the reasons list', () => {
    const [row] = sortQuoteRows([
      zspQuote({
        state: 'REFERRED',
        premium: null,
        parts: undefined,
        resultStatus: 'referred',
        message: 'Cowbell referred this submission to Zurich for its full application and underwriting process.',
      }),
    ]);
    expect(row.status).toBe('referred');
    expect(row.message).toMatch(/referred this submission to Zurich/);
  });
});

describe('--demo follows --coverage', () => {
  it('ml shows management liability from Carrier A and B by part, and Carrier C referred', () => {
    const s = demoScenario(parseCoverages('ml'));
    expect(s.kind).toBe('management_liability');
    expect(s.status.carrierQuotes.map((q) => q.carrierName)).toEqual(['Carrier A', 'Carrier B', 'Carrier C']);
    expect(s.status.carrierQuotes[2]).toMatchObject({ state: 'REFERRED', premium: null });
    const [a] = s.status.carrierQuotes;
    expect(a.parts?.map((p) => p.label)).toEqual(['D&O', 'EPL', 'Fiduciary', 'Crime']);
    expect(a.premium).toBe(a.parts!.reduce((sum, p) => sum + (p.premium ?? 0), 0));
    expect(a.quoteNumber).toMatch(/^DEMO-/);
  });

  it('a single part shows only that part', () => {
    const s = demoScenario(parseCoverages('dno'));
    expect(s.status.carrierQuotes[0].parts?.map((p) => p.part)).toEqual(['DNO']);
  });

  it('cyber shows a cyber quote, with a retention', () => {
    const s = demoScenario(parseCoverages('cyber'));
    expect(s.kind).toBe('cyber');
    expect(s.status.carrierQuotes.every((q) => q.coverage === 'CYBER')).toBe(true);
    expect(s.status.carrierQuotes.every((q) => /^Carrier [A-C]$/.test(q.carrierName))).toBe(true);
  });

  it('gl, bop and wc each get their own sample; gl with wc, or no sample, keeps the bakery GL and WC demo', () => {
    expect(demoKind(parseCoverages('gl'))).toBe('gl');
    expect(demoKind(parseCoverages('bop'))).toBe('bop');
    expect(demoKind(parseCoverages('wc'))).toBe('wc');
    expect(demoKind(parseCoverages('gl,wc'))).toBe('default');
    expect(demoScenario(parseCoverages('gl,wc')).status).toBe(DEMO_STATUS);
    expect(demoScenario(parseCoverages('umbrella')).status).toBe(DEMO_STATUS);
  });
});
