import { describe, it, expect, vi, afterEach } from 'vitest';
import inquirer from 'inquirer';
import type { InstantQuestion } from '@delegance/sdk';
import { askQuestions } from '../commands/instant-quote';
import { askKeylessQuestions } from '../commands/keyless-quote';
import { NonInteractiveError, guardPrompts } from '../utils/prompt-guard';

/**
 * One insured's intent, played against whatever screens askQuestions shows.
 * The scripted user understands both the old checkbox screens and the new
 * Yes/No and keep/change screens, so the same intent gives the same answers
 * map on either. (Run against main before this change, the expected map below
 * was what the old flow produced too.)
 */
const QUESTIONS: InstantQuestion[] = [
  { id: 'revenue', label: 'Annual revenue (USD)', type: 'currency', required: true, prefill: 850000 },
  { id: 'employees', label: 'Full-time employees', type: 'number', required: true, prefill: 6 },
  { id: 'delivery', label: 'Do you deliver orders?', type: 'yes_no', required: true, prefill: 'no' },
  {
    id: 'vehicles',
    label: 'How many vehicles make deliveries?',
    type: 'number',
    required: false,
    requiredIfShown: true,
    showIf: { questionId: 'delivery', equals: ['yes'] },
  },
  { id: 'mfa', label: 'MFA on every email account?', type: 'yes_no', required: true },
  { id: 'incident', label: 'Any cyber incident in the last 5 years?', type: 'yes_no', required: true },
  { id: 'backups', label: 'Back up data weekly?', type: 'yes_no', required: true, suggested: { value: 'yes', route: 'acord_suggest' } },
  {
    id: 'claims',
    label: 'Claims in the last 5 years',
    type: 'select',
    required: true,
    options: [{ value: '0', label: 'None' }, { value: '1', label: 'One' }],
  },
  { id: 'opt_note', label: 'Anything else?', type: 'text', required: false },
] as InstantQuestion[];

const INTENT = {
  trueFacts: new Set(['delivery', 'mfa', 'backups']),
  wrongKnown: new Set(['employees']),
  typed: { 'Full-time employees': '7', 'How many vehicles make deliveries?': '2', 'Do you deliver orders?': 'yes' } as Record<string, string>,
  picked: { 'Claims in the last 5 years': '1' } as Record<string, string>,
};

interface Choice { value: string; checked?: boolean }
const prompts: { type: string; name: string }[] = [];

/** A known value the insured disagrees with: a typed fact, or a yes/no that contradicts the truth. */
function knownIsWrong(id: string): boolean {
  if (INTENT.wrongKnown.has(id)) return true;
  const q = QUESTIONS.find((x) => x.id === id)!;
  if (q.type !== 'yes_no') return false;
  const known = String(q.prefill ?? (q.suggested as { value?: unknown } | undefined)?.value).toLowerCase();
  return (known === 'yes') !== INTENT.trueFacts.has(id);
}

function scriptedUser(qs: any[]): Record<string, unknown> {
  const q = qs[0];
  prompts.push({ type: q.type, name: q.name });
  const values = (q.choices as Choice[] | undefined)?.map((c) => c.value) ?? [];
  if (q.type === 'toggle' && q.name === 'change') return { change: values.filter(knownIsWrong) };
  if (q.type === 'toggle' && q.name === 'yes') return { yes: values.filter((id) => INTENT.trueFacts.has(id)) };
  // The old screens, for the control run against main.
  if (q.type === 'checkbox' && q.name === 'keep') return { keep: values.filter((id) => !knownIsWrong(id)) };
  if (q.type === 'checkbox' && q.name === 'yes') return { yes: values.filter((id) => INTENT.trueFacts.has(id)) };
  if (q.type === 'confirm') return { ok: true };
  const label = String(q.message).replace(/\u001b\[[0-9;]*m/g, '').replace(' (optional)', '');
  if (q.type === 'select') return { v: INTENT.picked[label] ?? INTENT.typed[label] };
  return { v: INTENT.typed[label] ?? '' };
}

afterEach(() => {
  vi.restoreAllMocks();
  prompts.length = 0;
});

describe('askQuestions', () => {
  it('turns one intent into the same answers map', async () => {
    vi.spyOn(inquirer, 'prompt').mockImplementation(((qs: any[]) => Promise.resolve(scriptedUser(qs))) as any);
    const { answers } = await askQuestions(QUESTIONS);
    expect(answers).toEqual({
      revenue: 850000,
      employees: 7,
      delivery: 'yes',
      vehicles: 2,
      mfa: 'yes',
      incident: 'no',
      backups: 'yes',
      claims: '1',
    });
  });

  it('asks no "Correct?" confirm, and uses only the toggle screens for checklists', async () => {
    vi.spyOn(inquirer, 'prompt').mockImplementation(((qs: any[]) => Promise.resolve(scriptedUser(qs))) as any);
    await askQuestions(QUESTIONS);
    expect(prompts.some((p) => p.type === 'confirm')).toBe(false);
    expect(prompts.some((p) => p.type === 'checkbox')).toBe(false);
    expect(prompts.filter((p) => p.type === 'toggle').map((p) => p.name)).toEqual(['change', 'yes']);
  });

  it('without a terminal the Yes/No screen is refused, never shown', async () => {
    const original = inquirer.prompt;
    guardPrompts();
    try {
      // vitest's stdin is not a TTY, so the guarded prompt must throw.
      await expect(askQuestions(QUESTIONS)).rejects.toBeInstanceOf(NonInteractiveError);
      await expect(askKeylessQuestions([{ id: 'mfa', label: 'MFA?', type: 'yes_no', required: true }]))
        .rejects.toBeInstanceOf(NonInteractiveError);
    } finally {
      (inquirer as unknown as { prompt: unknown }).prompt = original;
    }
  });

  it('keyless: every yes/no on one Yes/No screen, sent in the option value the question lists', async () => {
    const shown: any[] = [];
    vi.spyOn(inquirer, 'prompt').mockImplementation(((qs: any[]) => {
      shown.push(qs[0]);
      if (qs[0].type === 'toggle') return Promise.resolve({ yes: ['mfa'] });
      return Promise.resolve({ v: '12' });
    }) as any);
    const answers = await askKeylessQuestions([
      { id: 'mfa', label: 'MFA?', type: 'yes_no', required: true, options: [{ label: 'Yes', value: 'Yes' }, { label: 'No', value: 'No' }] },
      { id: 'staff', label: 'Employees', type: 'number', required: true },
      { id: 'incident', label: 'Incident?', type: 'yes_no', required: true, prefill: 'yes' },
    ]);
    expect(shown.map((p) => p.type)).toEqual(['toggle', 'input']);
    expect(shown[0].choices.map((c: Choice) => [c.value, c.checked])).toEqual([['mfa', false], ['incident', true]]);
    expect(answers).toEqual({ mfa: 'Yes', incident: 'no', staff: '12' });
  });

  it('keyless: a yes/no the toggle cannot carry (other option pair, unclear prefill) is asked on its own list', async () => {
    const shown: any[] = [];
    vi.spyOn(inquirer, 'prompt').mockImplementation(((qs: any[]) => {
      shown.push(qs[0]);
      if (qs[0].type === 'toggle') return Promise.resolve({ yes: [] });
      // Keep each prefill; the three-choice alarm question has none, so pick Not sure.
      return Promise.resolve({ v: qs[0].default ?? 'unknown' });
    }) as any);
    const answers = await askKeylessQuestions([
      { id: 'mfa', label: 'MFA?', type: 'yes_no', required: true },
      { id: 'own', label: 'Own the building?', type: 'yes_no', required: true, options: [{ label: 'Y', value: 'Y' }, { label: 'N', value: 'N' }], prefill: 'Y' },
      { id: 'lab', label: 'Lab work?', type: 'yes_no', required: true, options: [{ label: 'Yes', value: '1' }, { label: 'No', value: '0' }] },
      { id: 'sprk', label: 'Sprinklered?', type: 'yes_no', required: true, prefill: 'true' },
      {
        id: 'alarm',
        label: 'Central alarm?',
        type: 'yes_no',
        required: true,
        options: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }, { label: 'Not sure', value: 'unknown' }],
      },
    ]);
    expect(shown.map((p) => [p.type, p.name])).toEqual([['toggle', 'yes'], ['select', 'v'], ['input', 'v'], ['select', 'v']]);
    expect(shown[0].choices.map((c: Choice) => c.value)).toEqual(['mfa', 'lab']);
    expect(answers).toEqual({ mfa: 'no', lab: '0', own: 'Y', sprk: 'true', alarm: 'unknown' });
  });

  it('starts each yes/no at its known answer, else No', async () => {
    const seen: Choice[][] = [];
    vi.spyOn(inquirer, 'prompt').mockImplementation(((qs: any[]) => {
      if (qs[0].type === 'toggle' && qs[0].name === 'yes') seen.push(qs[0].choices);
      return Promise.resolve(scriptedUser(qs));
    }) as any);
    await askQuestions(QUESTIONS);
    expect(seen[0].map((c) => [c.value, c.checked])).toEqual([
      ['delivery', false],
      ['mfa', false],
      ['incident', false],
      ['backups', true],
    ]);
  });
});
