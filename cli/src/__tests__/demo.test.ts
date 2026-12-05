import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { runDemo } from '../commands/instant-quote';
import {
  DEMO_BUSINESS,
  DEMO_CYBER_BUSINESS,
  DEMO_GL_BUSINESS,
  DEMO_ML_BUSINESS,
  DEMO_PICKER_CHOICES,
  DEMO_WC_BUSINESS,
  demoScenario,
} from '../commerce/demo';
import { parseCoverages } from '../commerce/questions';

const strip = (s: string): string => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

// Carriers and wholesalers we quote with or know by name. A real name beside a
// sample premium reads as a real quote from that company, so demo output may
// only say Carrier A, B or C.
const REAL_NAMES = [
  'Coterie', 'Chubb', 'Pie Insurance', 'AmTrust', 'Markel', 'CNA', 'Coalition', 'Hiscox', 'Hartford',
  'Travelers', 'Next Insurance', 'Cowbell', 'Zurich', 'At-Bay', 'Corvus', 'Tokio Marine', 'Berkshire',
  'biBERK', 'Liberty Mutual', 'Nationwide', 'Progressive', 'Thimble', 'Simply Business', 'Attune', 'Blitz',
  'Pathpoint', 'Beazley', 'Embroker', 'Vouch', 'Kinsale', 'Nautilus', 'Great American', 'Philadelphia Insurance',
  'Cincinnati', 'Erie', 'Westfield', 'Acuity', 'Hanover', 'Selective', 'Employers Holdings', 'Hippo',
  'Lemonade', 'Allstate', 'State Farm', 'Geico', 'AIG', 'Munich Re', 'Axa', 'Starr', 'Sompo', 'Intact',
  'Burns & Wilcox', 'RT Specialty', 'CRC', 'AmWINS', 'Propeller', 'ICW', 'Accident Fund', 'Guard Insurance',
  'Berkley', 'ZSP',
];
const REAL = new RegExp(`\\b(${REAL_NAMES.map((n) => n.replace(/[.*+?^${}()|[\]\\&]/g, '\\$&')).join('|')})\\b`, 'i');

let out = '';
const network: string[] = [];

beforeEach(() => {
  out = '';
  network.length = 0;
  const record = (chunk: unknown): boolean => { out += String(chunk); return true; };
  vi.spyOn(process.stdout, 'write').mockImplementation(record);
  vi.spyOn(process.stderr, 'write').mockImplementation(record);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out += `${a.join(' ')}\n`; });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { out += `${a.join(' ')}\n`; });
  const trip = (name: string) => (() => { network.push(name); throw new Error(`demo touched the network: ${name}`); }) as any;
  vi.spyOn(globalThis, 'fetch').mockImplementation(trip('fetch'));
  vi.spyOn(http, 'request').mockImplementation(trip('http.request'));
  vi.spyOn(http, 'get').mockImplementation(trip('http.get'));
  vi.spyOn(https, 'request').mockImplementation(trip('https.request'));
  vi.spyOn(https, 'get').mockImplementation(trip('https.get'));
  vi.spyOn(net, 'connect').mockImplementation(trip('net.connect'));
});

afterEach(() => vi.restoreAllMocks());

const CASES: [string | undefined, string][] = [
  ['gl', DEMO_GL_BUSINESS],
  ['bop', DEMO_BUSINESS],
  ['wc', DEMO_WC_BUSINESS],
  ['cyber', DEMO_CYBER_BUSINESS],
  ['ml', DEMO_ML_BUSINESS],
  ['dno', DEMO_ML_BUSINESS],
  ['gl,wc', DEMO_BUSINESS],
];

describe('the real-name scan', () => {
  it('control: catches a real name, and passes the generic ones', () => {
    expect('Carrier A  Cyber  $1,450').not.toMatch(REAL);
    expect('Chubb  Cyber  $1,450').toMatch(REAL);
    expect('quoted by the hartford').toMatch(REAL);
  });
});

describe('--demo --scripted, per coverage', () => {
  it.each(CASES)('%s: plays every screen, labels it DEMO, no network, no real name', async (coverage, business) => {
    await runDemo(false, undefined, coverage, { scripted: true, pauseMs: 0 });
    const text = strip(out);
    expect(network).toEqual([]);
    expect(text).toContain(`DEMO quote for ${business}. Nothing leaves this machine.`);
    expect(text).toMatch(/DEMO Your answers\. Space flips the one you're on, Enter continues\./);
    expect(text).toContain('DEMO bind request preview (nothing is sent):');
    expect(text).toContain('DEMO: sample premiums, nothing went to a carrier.');
    expect(text).toMatch(/★ Recommended: Carrier [A-C]/);
    // Every carrier answered on its own line, a decline or referral among them.
    expect(text).toMatch(/Asking \d carriers \(DEMO\)/);
    expect(text).toMatch(/✖ Carrier [A-C]\s+Declined|● Carrier [A-C]\s+Referred to an underwriter/);
    expect(text).not.toContain('Correct?');
    expect(text).not.toMatch(REAL);
  }, 15_000);

  it('bop asks about the building, which the bakery GL + WC demo does not', async () => {
    await runDemo(false, undefined, 'bop', { scripted: true, pauseMs: 0 });
    expect(strip(out)).toContain('Sprinklers in the building?');
    expect(strip(out)).toMatch(/Business Owner|BOP/);
  }, 15_000);

  it('ml shows a per-part table for each priced carrier', async () => {
    await runDemo(false, undefined, 'ml', { scripted: true, pauseMs: 0 });
    const text = strip(out);
    expect(text).toContain('Carrier A, Management Liability by part:');
    expect(text).toContain('Carrier B, Management Liability by part:');
    expect(text).toMatch(/D&O\s+\$1,000,000/);
    expect(text).toMatch(/● Carrier C\s+Referred to an underwriter/);
    expect(text).toContain('a Delegance broker binds it');
  }, 15_000);

  it('the scripted answers change what the flow asks: a flipped Yes reveals its follow-up', async () => {
    await runDemo(false, undefined, 'gl', { scripted: true, pauseMs: 0 });
    expect(strip(out)).toContain('Share of revenue from tree work (%)');
  }, 15_000);

  it('with no --coverage, shows the coverage picker first, then plays the pick', async () => {
    await runDemo(false, undefined, undefined, { scripted: true, pauseMs: 0 });
    const text = strip(out);
    expect(text).toContain('DEMO Which coverage should the demo quote?');
    DEMO_PICKER_CHOICES.forEach((c) => expect(text).toContain(c.name));
    expect(text).toContain(`DEMO quote for ${DEMO_CYBER_BUSINESS}.`);
    expect(text).not.toMatch(REAL);
    expect(network).toEqual([]);
  }, 15_000);
});

describe('--demo with no terminal', () => {
  it('asks nothing: no picker, the bakery sample answers, no network', async () => {
    await runDemo(false);
    const text = strip(out);
    expect(text).not.toContain('Which coverage');
    expect(text).toContain(`DEMO quote for ${DEMO_BUSINESS}.`);
    expect(text).toContain('Sample answers (a real quote asks you these):');
    expect(text).not.toMatch(REAL);
    expect(network).toEqual([]);
  }, 15_000);

  it.each(CASES)('--json %s: one JSON document on stdout, DEMO flagged, no real name', async (coverage) => {
    let stdout = '';
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { stdout += `${a.join(' ')}\n`; });
    await runDemo(true, undefined, coverage);
    const doc = JSON.parse(stdout);
    expect(doc.demo).toBe(true);
    expect(stdout).not.toMatch(REAL);
    expect(network).toEqual([]);
  });

  it('every scenario names only Carrier A, B or C', () => {
    for (const [coverage] of CASES) {
      for (const q of demoScenario(parseCoverages(String(coverage))).status.carrierQuotes) {
        expect(q.carrierName).toMatch(/^Carrier [A-C]$/);
      }
    }
  });
});
