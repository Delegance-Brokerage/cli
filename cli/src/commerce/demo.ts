/**
 * The `--demo` walkthrough: canned quotes that never touch the server. Every
 * business is made up, every premium is sample data, every carrier is named
 * Carrier A/B/C, and every screen is labelled DEMO.
 *
 * `--coverage` picks the sample: gl, bop, wc, cyber, or ml (or one ML part:
 * dno, epl, fiduciary, crime). gl and wc together, or a coverage with no
 * sample of its own, show the bakery GL + WC quote. With no `--coverage`, an
 * interactive demo asks which coverage to show; a demo with no terminal shows
 * the bakery quote.
 */

import type { InstantQuestion, InstantQuoteStatus } from '@delegance/sdk';
import type { ScriptKey } from '../utils/scripted-prompt';

export const DEMO_BUSINESS = 'Riverbend Bakery (demo), Austin TX';

/** Short labels for the sample-answers block a non-interactive demo prints. */
export const DEMO_SHORT_LABELS: Record<string, string> = {
  annual_revenue: 'Annual revenue',
  employees: 'Full-time employees',
  delivery: 'Delivers orders',
  delivery_vehicles: 'Delivery vehicles',
  claims_5y: 'Claims in last 5 years',
};

const CLAIMS_OPTIONS = [
  { value: '0', label: 'None' },
  { value: '1', label: 'One' },
  { value: '2+', label: 'Two or more' },
];

export const DEMO_QUESTIONS: InstantQuestion[] = [
  { id: 'annual_revenue', label: 'Annual revenue (USD)', type: 'currency', required: true, prefill: 850000 },
  { id: 'employees', label: 'Full-time employees', type: 'number', required: true, prefill: 6 },
  {
    id: 'delivery',
    label: 'Do you deliver orders to customers?',
    type: 'yes_no',
    required: true,
    prefill: 'no',
  },
  {
    id: 'delivery_vehicles',
    label: 'How many vehicles make deliveries?',
    type: 'number',
    required: false,
    requiredIfShown: true,
    showIf: { questionId: 'delivery', equals: ['yes'] },
  },
  {
    id: 'claims_5y',
    label: 'Claims in the last 5 years',
    type: 'select',
    required: true,
    options: CLAIMS_OPTIONS,
    prefill: '0',
  },
];

/** Carrier quotes as newer servers send them: limits and deductible included. */
type DemoCarrierQuote = InstantQuoteStatus['carrierQuotes'][number] & { limits: string | null; deductible: number | null };

export type DemoStatus = InstantQuoteStatus & { effectiveDate: string; carrierQuotes: DemoCarrierQuote[] };

export const DEMO_STATUS: DemoStatus = {
  submissionId: 'demo-submission',
  effectiveDate: '2026-11-01',
  coverages: ['general_liability', 'workers_comp'],
  expiresAt: null,
  submitted: true,
  submitStatus: 'completed',
  allCarriersResolved: true,
  awaitingBrokerReviewCount: 0,
  carrierQuotes: [
    { opportunityId: 'demo-1', carrierId: 'CARRIER_A', carrierName: 'Carrier A', coverage: 'CGL', state: 'QUOTED', marketStatus: 'quote', premium: 612, quoteNumber: 'DEMO-GL-1', bindable: true, limits: '$1M per occurrence / $2M aggregate', deductible: 500 },
    { opportunityId: 'demo-2', carrierId: 'CARRIER_B', carrierName: 'Carrier B', coverage: 'CGL', state: 'QUOTED', marketStatus: 'quote', premium: 748, quoteNumber: 'DEMO-GL-2', bindable: true, limits: '$1M per occurrence / $2M aggregate', deductible: 1000 },
    { opportunityId: 'demo-3', carrierId: 'CARRIER_C', carrierName: 'Carrier C', coverage: 'WC', state: 'QUOTED', marketStatus: 'quote', premium: 1184, quoteNumber: 'DEMO-WC-1', bindable: true, limits: 'Statutory / $1M employers liability', deductible: 0 },
    { opportunityId: 'demo-4', carrierId: 'CARRIER_B', carrierName: 'Carrier B', coverage: 'WC', state: 'DECLINED', marketStatus: 'declined', premium: null, quoteNumber: null, bindable: false, limits: null, deductible: null },
  ],
};

/** Which demo a coverage list asks for. */
export type DemoKind = 'default' | 'gl' | 'bop' | 'wc' | 'cyber' | 'management_liability';

/** The coverage picker an interactive demo shows when no --coverage was given. */
export const DEMO_PICKER_CHOICES: { name: string; value: string }[] = [
  { name: 'General liability', value: 'gl' },
  { name: "Business owner's policy (BOP)", value: 'bop' },
  { name: 'Cyber', value: 'cyber' },
  { name: 'Management liability (D&O, EPL, fiduciary, crime)', value: 'ml' },
  { name: "Workers' comp", value: 'wc' },
];

// ── Sample quotes ─────────────────────────────────────────────────────────

const quoted = (
  id: string,
  carrier: 'A' | 'B' | 'C',
  coverage: string,
  premium: number,
  limits: string,
  deductible: number,
  bindable = true,
): DemoCarrierQuote => ({
  opportunityId: id,
  carrierId: `CARRIER_${carrier}`,
  carrierName: `Carrier ${carrier}`,
  coverage,
  state: 'QUOTED',
  marketStatus: 'quote',
  premium,
  quoteNumber: id.toUpperCase(),
  bindable,
  limits,
  deductible,
});

const declined = (id: string, carrier: 'A' | 'B' | 'C', coverage: string): DemoCarrierQuote => ({
  opportunityId: id,
  carrierId: `CARRIER_${carrier}`,
  carrierName: `Carrier ${carrier}`,
  coverage,
  state: 'DECLINED',
  marketStatus: 'declined',
  outcome: 'declined',
  premium: null,
  quoteNumber: null,
  bindable: false,
  limits: null,
  deductible: null,
});

const referred = (id: string, carrier: 'A' | 'B' | 'C', coverage: string): DemoCarrierQuote => ({
  opportunityId: id,
  carrierId: `CARRIER_${carrier}`,
  carrierName: `Carrier ${carrier}`,
  coverage,
  state: 'REFERRED',
  marketStatus: 'pending',
  outcome: 'referred',
  premium: null,
  quoteNumber: null,
  bindable: false,
  limits: null,
  deductible: null,
});

const withQuotes = (coverages: string[], carrierQuotes: DemoCarrierQuote[]): DemoStatus => ({ ...DEMO_STATUS, coverages, carrierQuotes });

// ── General liability: a landscaper ───────────────────────────────────────

export const DEMO_GL_BUSINESS = 'Summit Ridge Landscaping (demo), Boise ID';

export const DEMO_GL_QUESTIONS: InstantQuestion[] = [
  { id: 'demo_gl_revenue', label: 'Annual revenue (USD)', type: 'currency', required: true, prefill: 640000 },
  { id: 'demo_gl_employees', label: 'Full-time employees', type: 'number', required: true, prefill: 9 },
  { id: 'demo_gl_claims', label: 'Claims in the last 5 years', type: 'select', required: true, options: CLAIMS_OPTIONS, prefill: '0' },
  { id: 'demo_gl_pesticides', label: 'Apply pesticides or herbicides?', type: 'yes_no', required: true, prefill: 'yes' },
  { id: 'demo_gl_subs', label: 'Hire subcontractors?', type: 'yes_no', required: true, prefill: 'no' },
  { id: 'demo_gl_trees', label: 'Any tree work above 15 feet?', type: 'yes_no', required: true },
  { id: 'demo_gl_snow', label: 'Plow snow for customers?', type: 'yes_no', required: true },
  {
    id: 'demo_gl_tree_share',
    label: 'Share of revenue from tree work (%)',
    type: 'number',
    required: false,
    requiredIfShown: true,
    showIf: { questionId: 'demo_gl_trees', equals: ['yes'] },
  },
];

const GL_LIMITS = '$1M per occurrence / $2M aggregate';
const GL_STATUS = withQuotes(['general_liability'], [
  quoted('demo-gl-a', 'A', 'CGL', 1280, GL_LIMITS, 500),
  quoted('demo-gl-b', 'B', 'CGL', 1465, GL_LIMITS, 1000),
  referred('demo-gl-c', 'C', 'CGL'),
]);

// ── BOP: the bakery, with its building ────────────────────────────────────

export const DEMO_BOP_QUESTIONS: InstantQuestion[] = [
  ...DEMO_QUESTIONS,
  { id: 'demo_bop_sqft', label: 'Building square feet', type: 'number', required: true, prefill: 2400 },
  { id: 'demo_bop_own', label: 'Own the building?', type: 'yes_no', required: true, prefill: 'no' },
  { id: 'demo_bop_sprinklers', label: 'Sprinklers in the building?', type: 'yes_no', required: true },
  { id: 'demo_bop_fryer', label: 'Deep fryers on site?', type: 'yes_no', required: true },
];

const BOP_LIMITS = '$1M / $2M, $60K contents';
const BOP_STATUS = withQuotes(['business_owners'], [
  quoted('demo-bop-a', 'A', 'BOP', 1890, BOP_LIMITS, 1000),
  quoted('demo-bop-b', 'B', 'BOP', 2140, BOP_LIMITS, 500, false),
  declined('demo-bop-c', 'C', 'BOP'),
]);

// ── Workers' comp: a plumber ──────────────────────────────────────────────

export const DEMO_WC_BUSINESS = 'Cornerstone Plumbing (demo), Raleigh NC';

export const DEMO_WC_QUESTIONS: InstantQuestion[] = [
  { id: 'demo_wc_payroll', label: 'Annual payroll (USD)', type: 'currency', required: true, prefill: 410000 },
  { id: 'demo_wc_employees', label: 'Full-time employees', type: 'number', required: true, prefill: 7 },
  { id: 'demo_wc_subs_wc', label: 'Every subcontractor carries its own workers comp?', type: 'yes_no', required: true, prefill: 'yes' },
  { id: 'demo_wc_height', label: 'Any work above three stories?', type: 'yes_no', required: true },
  { id: 'demo_wc_out_of_state', label: 'Any employee works out of state?', type: 'yes_no', required: true },
  {
    id: 'demo_wc_claims',
    label: 'Workers comp claims in the last 3 years',
    type: 'select',
    required: true,
    options: [{ value: '0', label: 'None' }, { value: '1', label: 'One' }, { value: '2+', label: 'Two or more' }],
  },
];

const WC_LIMITS = 'Statutory / $1M employers liability';
const WC_STATUS = withQuotes(['workers_comp'], [
  quoted('demo-wc-a', 'A', 'WC', 6420, WC_LIMITS, 0),
  quoted('demo-wc-b', 'B', 'WC', 5980, WC_LIMITS, 0, false),
  declined('demo-wc-c', 'C', 'WC'),
]);

// ── Cyber: a dental practice ──────────────────────────────────────────────

export const DEMO_CYBER_BUSINESS = 'Lakeside Dental Group (demo), Madison WI';

export const DEMO_CYBER_QUESTIONS: InstantQuestion[] = [
  { id: 'demo_cyber_revenue', label: 'Annual revenue (USD)', type: 'currency', required: true, prefill: 1200000 },
  { id: 'demo_cyber_records', label: 'Patient records held', type: 'number', required: true, prefill: 8000 },
  { id: 'demo_cyber_mfa', label: 'MFA on every email account?', type: 'yes_no', required: true, prefill: 'yes' },
  { id: 'demo_cyber_backups', label: 'Back up critical data at least weekly?', type: 'yes_no', required: true, prefill: 'yes' },
  { id: 'demo_cyber_incidents', label: 'Any cyber incident in the last 5 years?', type: 'yes_no', required: true, prefill: 'no' },
  { id: 'demo_cyber_training', label: 'Phishing training for staff every year?', type: 'yes_no', required: true },
];

const CYBER_STATUS = withQuotes(['cyber'], [
  quoted('demo-cy-a', 'A', 'CYBER', 1450, '$1M aggregate', 10000),
  quoted('demo-cy-b', 'B', 'CYBER', 1985, '$1M aggregate', 5000),
  declined('demo-cy-c', 'C', 'CYBER'),
]);

// ── Management liability: a consultancy, priced by part ───────────────────

const ML_PARTS = [
  { part: 'DNO', label: 'D&O', coverage: 'executive_liability' },
  { part: 'EPL', label: 'EPL', coverage: 'employment_practices' },
  { part: 'FIDUCIARY', label: 'Fiduciary', coverage: 'fiduciary_liability' },
  { part: 'CRIME', label: 'Crime', coverage: 'crime' },
] as const;

/** Per-part sample terms: [limit, retention, Carrier A premium, Carrier B premium]. */
const ML_SAMPLE: Record<string, [number, number, number, number]> = {
  DNO: [1_000_000, 0, 850, 1_040],
  EPL: [1_000_000, 2_500, 2_310, 2_660],
  FIDUCIARY: [1_000_000, 0, 540, 610],
  CRIME: [1_000_000, 5_000, 1_640, 1_820],
};

export const DEMO_ML_BUSINESS = 'Front Range Consulting (demo), Denver CO';

export const DEMO_ML_QUESTIONS: InstantQuestion[] = [
  { id: 'demo_ml_employees', label: 'Full-time employees', type: 'number', required: true, prefill: 42 },
  { id: 'demo_ml_total_assets', label: 'Total assets (USD)', type: 'currency', required: true, prefill: 3_000_000 },
  {
    id: 'demo_ml_prior_claims',
    label: 'Any management liability claim or notice in the past 5 years?',
    type: 'yes_no',
    required: true,
    prefill: 'no',
  },
  {
    id: 'demo_ml_warranty',
    label: 'Aware of anything that could lead to a claim?',
    type: 'yes_no',
    required: true,
    prefill: 'no',
  },
  { id: 'demo_ml_handbook', label: 'Written employee handbook with an anti-harassment policy?', type: 'yes_no', required: true },
  { id: 'demo_ml_layoffs', label: 'Layoffs in the last 12 months, or planned in the next 12?', type: 'yes_no', required: true },
  {
    id: 'demo_ml_entity',
    label: 'Ownership',
    type: 'select',
    required: true,
    options: [
      { value: 'private', label: 'Privately held' },
      { value: 'nonprofit', label: 'Nonprofit' },
    ],
  },
];

Object.assign(DEMO_SHORT_LABELS, {
  demo_gl_revenue: 'Annual revenue',
  demo_gl_employees: 'Full-time employees',
  demo_gl_claims: 'Claims in last 5 years',
  demo_gl_pesticides: 'Applies pesticides',
  demo_gl_subs: 'Hires subcontractors',
  demo_gl_trees: 'Tree work above 15 ft',
  demo_gl_snow: 'Plows snow',
  demo_gl_tree_share: 'Tree work share',
  demo_bop_sqft: 'Building square feet',
  demo_bop_own: 'Owns the building',
  demo_bop_sprinklers: 'Sprinklered',
  demo_bop_fryer: 'Deep fryers',
  demo_wc_payroll: 'Annual payroll',
  demo_wc_employees: 'Full-time employees',
  demo_wc_subs_wc: 'Subs carry own WC',
  demo_wc_height: 'Work above 3 stories',
  demo_wc_out_of_state: 'Out-of-state work',
  demo_wc_claims: 'WC claims in last 3 years',
  demo_ml_employees: 'Full-time employees',
  demo_ml_total_assets: 'Total assets',
  demo_ml_prior_claims: 'Claims in last 5 years',
  demo_ml_warranty: 'Known circumstances',
  demo_ml_handbook: 'Employee handbook',
  demo_ml_layoffs: 'Layoffs',
  demo_ml_entity: 'Ownership',
  demo_cyber_revenue: 'Annual revenue',
  demo_cyber_records: 'Patient records',
  demo_cyber_mfa: 'MFA on email',
  demo_cyber_backups: 'Weekly backups',
  demo_cyber_incidents: 'Incidents in last 5 years',
  demo_cyber_training: 'Phishing training',
});

const ML_IDS = new Set(['management_liability', ...ML_PARTS.map((p) => p.coverage)]);

/** Coverage ids (already alias-mapped) to the demo they show. */
export function demoKind(coverages: string[]): DemoKind {
  const has = (...ids: string[]): boolean => coverages.some((c) => ids.includes(c));
  if (coverages.some((c) => ML_IDS.has(c))) return 'management_liability';
  if (has('cyber', 'cyber_liability')) return 'cyber';
  if (has('bop', 'business_owners')) return 'bop';
  const gl = has('gl', 'general_liability');
  const wc = has('wc', 'workers_comp');
  if (gl && wc) return 'default';
  if (wc) return 'wc';
  if (gl && coverages.length === 1) return 'gl';
  return 'default';
}

/** The ML parts a coverage list asks for: the package means all four. */
function mlPartsFor(coverages: string[]): (typeof ML_PARTS)[number][] {
  if (coverages.includes('management_liability')) return [...ML_PARTS];
  const picked = ML_PARTS.filter((p) => coverages.includes(p.coverage));
  return picked.length > 0 ? picked : [...ML_PARTS];
}

function mlQuote(carrier: 'A' | 'B', parts: (typeof ML_PARTS)[number][]): DemoCarrierQuote {
  const col = carrier === 'A' ? 2 : 3;
  const rows = parts.map((p) => {
    const s = ML_SAMPLE[p.part];
    return { part: p.part, label: p.label, limit: s[0], retention: s[1], premium: s[col] };
  });
  const total = rows.reduce((sum, r) => sum + r.premium, 0);
  return {
    opportunityId: `demo-ml-${carrier.toLowerCase()}`,
    carrierId: `CARRIER_${carrier}`,
    carrierName: `Carrier ${carrier}`,
    coverage: 'management_liability',
    state: 'QUOTED',
    marketStatus: 'quote',
    premium: total,
    quoteNumber: `DEMO-ML-${carrier}`,
    // Management liability quotes are not bindable online yet: a broker binds them.
    bindable: false,
    limits: `$1M each part (${rows.map((r) => r.label).join(', ')})`,
    deductible: null,
    parts: rows,
  };
}

export interface DemoScenario {
  kind: DemoKind;
  business: string;
  questions: InstantQuestion[];
  status: DemoStatus;
}

/**
 * The demo for a coverage list. Sample data only, every carrier named
 * Carrier A/B/C, and every screen it prints is labelled DEMO.
 */
export function demoScenario(coverages: string[]): DemoScenario {
  const kind = demoKind(coverages);
  switch (kind) {
    case 'management_liability': {
      const parts = mlPartsFor(coverages);
      return {
        kind,
        business: DEMO_ML_BUSINESS,
        questions: DEMO_ML_QUESTIONS,
        status: withQuotes(['management_liability'], [mlQuote('A', parts), mlQuote('B', parts), referred('demo-ml-c', 'C', 'management_liability')]),
      };
    }
    case 'cyber':
      return { kind, business: DEMO_CYBER_BUSINESS, questions: DEMO_CYBER_QUESTIONS, status: CYBER_STATUS };
    case 'bop':
      return { kind, business: DEMO_BUSINESS, questions: DEMO_BOP_QUESTIONS, status: BOP_STATUS };
    case 'wc':
      return { kind, business: DEMO_WC_BUSINESS, questions: DEMO_WC_QUESTIONS, status: WC_STATUS };
    case 'gl':
      return { kind, business: DEMO_GL_BUSINESS, questions: DEMO_GL_QUESTIONS, status: GL_STATUS };
    default:
      return { kind, business: DEMO_BUSINESS, questions: DEMO_QUESTIONS, status: DEMO_STATUS };
  }
}

// ── --scripted: the keys a hands-free demo presses ────────────────────────
// One entry per screen, in the order the flow shows them. `type:` keys are
// typed one character at a time. A screen past the end gets a bare Enter.

export type DemoKey = ScriptKey;

const KEEP = ['enter'] as DemoKey[];

export const DEMO_SCRIPTS: Record<DemoKind, DemoKey[][]> = {
  // Bakery GL + WC: keep the known answers, flip delivery to Yes, say 1 vehicle.
  default: [KEEP, ['space', 'enter'], ['type:1', 'enter']],
  // Landscaper: flip tree work to Yes, then answer the follow-up it reveals.
  gl: [KEEP, ['down', 'down', 'space', 'enter'], ['type:10', 'enter']],
  // Bakery BOP: flip sprinklers to Yes.
  bop: [KEEP, ['down', 'down', 'space', 'enter']],
  // Plumber: leave the Yes/No answers, pick "None" for claims.
  wc: [KEEP, ['down', 'enter'], ['enter']],
  // Dental practice: flip phishing training to Yes.
  cyber: [KEEP, ['down', 'down', 'down', 'space', 'enter']],
  // Consultancy: flip the handbook to Yes, pick "Privately held".
  management_liability: [KEEP, ['down', 'down', 'space', 'enter'], ['enter']],
};

/** The picker keys that land on a coverage (the picker lists DEMO_PICKER_CHOICES in order). */
export function pickerKeys(value: string): DemoKey[] {
  const i = Math.max(0, DEMO_PICKER_CHOICES.findIndex((c) => c.value === value));
  return [...Array.from({ length: i }, (): DemoKey => 'down'), 'enter'];
}

/** What a scripted demo with no --coverage picks. */
export const SCRIPTED_PICK = 'cyber';
