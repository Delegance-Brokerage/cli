import { describe, it, expect } from 'vitest';
import { PassThrough } from 'node:stream';
import inquirer from 'inquirer';
import {
  KEEP_CHANGE_HINT,
  KEEP_CHANGE_STATES,
  YES_NO_HINT,
  renderToggleRows,
  togglePrompt,
  toggleSummary,
} from '../utils/toggle-prompt';

const strip = (s: string): string => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

const CHOICES = [
  { name: 'MFA on every email account?', value: 'mfa', checked: true },
  { name: 'Back up critical data at least weekly?', value: 'backups', checked: true },
  { name: 'Any cyber incident in the last 5 years?', value: 'incidents', checked: false },
];

async function run(keys: string[], extra: Record<string, unknown> = {}) {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  const output = new PassThrough();
  let screen = '';
  output.on('data', (d) => { screen += d.toString(); });
  const prompt = inquirer.createPromptModule({ input, output } as any);
  const Base = (prompt as unknown as { prompts: Record<string, any> }).prompts.checkbox;
  prompt.registerPrompt('toggle', togglePrompt(Base));
  const answer = prompt([
    { type: 'toggle', name: 'on', message: 'Your answers.', choices: CHOICES.map((c) => ({ ...c })), ...extra } as any,
  ]);
  for (const k of keys) {
    await new Promise((r) => setTimeout(r, 5));
    input.write(k);
  }
  const result = (await answer) as { on: string[] };
  return { on: result.on, screen: strip(screen) };
}

describe('toggle prompt', () => {
  it('Enter alone keeps every starting answer', async () => {
    const { on } = await run(['\r']);
    expect(on).toEqual(['mfa', 'backups']);
  });

  it('space flips the row under the cursor', async () => {
    const { on } = await run([' ', '\r']);
    expect(on).toEqual(['backups']);
  });

  it('space after moving down flips that row, and flips back on a second press', async () => {
    const down = '\u001b[B';
    expect((await run([down, down, ' ', '\r'])).on).toEqual(['mfa', 'backups', 'incidents']);
    expect((await run([down, ' ', ' ', '\r'])).on).toEqual(['mfa', 'backups']);
  });

  it('a, i and number keys do nothing', async () => {
    const { on } = await run(['a', 'i', '1', '3', '\r']);
    expect(on).toEqual(['mfa', 'backups']);
  });

  it('shows each answer as a word, and the hint names what space does', async () => {
    const { screen } = await run(['\r']);
    expect(screen).toContain(YES_NO_HINT);
    expect(screen).toMatch(/Yes\s+MFA on every email account\?/);
    expect(screen).toMatch(/No\s+Any cyber incident in the last 5 years\?/);
    expect(screen).not.toContain('to select');
    expect(screen).not.toContain('toggle all');
  });

  it('keep/change states use their own hint', async () => {
    const { on, screen } = await run([' ', '\r'], { states: KEEP_CHANGE_STATES, hint: KEEP_CHANGE_HINT });
    expect(screen).toContain(KEEP_CHANGE_HINT);
    expect(screen).toMatch(/change\s+MFA/);
    expect(on).toEqual(['backups']);
  });
});

describe('renderToggleRows', () => {
  it('pads the state word to one column and marks the cursor row', () => {
    const rows = renderToggleRows(CHOICES, 1, { on: { label: 'Yes', color: 'green' }, off: { label: 'No', color: 'red' } }).map(strip);
    expect(rows).toEqual([
      '  Yes  MFA on every email account?',
      '❯ Yes  Back up critical data at least weekly?',
      '  No   Any cyber incident in the last 5 years?',
    ]);
  });

  it('summarizes the answered screen', () => {
    expect(toggleSummary(CHOICES, { on: { label: 'Yes', color: 'green' }, off: { label: 'No', color: 'red' } })).toBe('Yes 2, No 1');
    expect(toggleSummary([{ checked: false }], KEEP_CHANGE_STATES)).toBe('keep 1');
  });
});
