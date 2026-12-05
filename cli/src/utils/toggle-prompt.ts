/**
 * A list where every row shows its current answer as a word, and space flips
 * the row the cursor is on:
 *
 *   Your answers. Space flips the one you're on, Enter continues.
 *
 *   ❯ Yes  MFA on every email account?
 *     Yes  Back up critical data at least weekly?
 *     No   Any cyber incident in the last 5 years?
 *
 * Testers found checkboxes unclear (2026-10-30): an empty box read as "not
 * answered", and the known-answers screen said "space to select" where space
 * unchecked. Here each row names its state, and the hint names what space
 * does. Only space and Enter act; a, i and the number keys do nothing, so a
 * stray key cannot flip every answer at once.
 *
 * The prompt resolves to the values of the rows in the `on` state.
 */

import inquirer from 'inquirer';
import chalk from 'chalk';
import {
  createPrompt,
  isDownKey,
  isEnterKey,
  isSpaceKey,
  isUpKey,
  makeTheme,
  useKeypress,
  usePagination,
  usePrefix,
  useState,
} from '@inquirer/core';

export interface ToggleState {
  /** The word a row shows in this state ("Yes", "change"). */
  label: string;
  color: 'green' | 'red' | 'yellow' | 'dim';
}

export interface ToggleStates {
  on: ToggleState;
  off: ToggleState;
}

export const YES_NO_STATES: ToggleStates = {
  on: { label: 'Yes', color: 'green' },
  off: { label: 'No', color: 'red' },
};

export const KEEP_CHANGE_STATES: ToggleStates = {
  on: { label: 'change', color: 'yellow' },
  off: { label: 'keep', color: 'green' },
};

export const YES_NO_HINT = "Space flips the one you're on, Enter continues.";
export const KEEP_CHANGE_HINT = "Space marks the one you're on to ask again, Enter continues.";

function paint(state: ToggleState, text: string): string {
  return state.color === 'dim' ? chalk.dim(text) : chalk[state.color](text);
}

/** One row per choice, the state word padded to one column. Exported for tests. */
export function renderToggleRows(
  rows: { name: string; checked?: boolean }[],
  pointer: number,
  states: ToggleStates,
): string[] {
  const width = Math.max(states.on.label.length, states.off.label.length);
  return rows.map((row, i) => {
    const state = row.checked ? states.on : states.off;
    const word = paint(state, state.label.padEnd(width));
    const cursor = i === pointer ? chalk.cyan('❯') : ' ';
    return `${cursor} ${word}  ${row.name}`;
  });
}

/** The line left on screen once answered: "Yes 2, No 1". Exported for tests. */
export function toggleSummary(rows: { checked?: boolean }[], states: ToggleStates): string {
  const on = rows.filter((r) => r.checked).length;
  const off = rows.length - on;
  const parts = [[states.on, on], [states.off, off]] as const;
  return parts
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${s.label} ${n}`)
    .join(', ');
}

interface ToggleChoice {
  name: string;
  value?: unknown;
  checked?: boolean;
}

interface ToggleConfig {
  message: string;
  choices: (ToggleChoice | string)[];
  states?: ToggleStates;
  hint?: string;
  /** The legacy question prefix (the demo's DEMO); inquirer 10+ reads `theme.prefix`. */
  prefix?: string;
  pageSize?: number;
  theme?: Record<string, unknown>;
}

/**
 * Inquirer 10+ builds prompts as functions, with no Base class to extend, so
 * the toggle is its own prompt on @inquirer/core, the kit inquirer's own
 * prompts use. Only the arrows, space and Enter act; a, i and the number keys
 * do nothing. Question options: `states` (default Yes/No) and `hint`.
 */
export const toggle = createPrompt<unknown[], ToggleConfig>((config, done) => {
  const states = config.states ?? YES_NO_STATES;
  const hint = config.hint ?? YES_NO_HINT;
  const theme = makeTheme(config.prefix === undefined ? undefined : { prefix: config.prefix }, config.theme as any);
  const [status, setStatus] = useState<'idle' | 'done'>('idle');
  const [items, setItems] = useState<ToggleChoice[]>(() =>
    config.choices.map((c) => (typeof c === 'string' ? { name: c, value: c, checked: false } : { ...c, checked: !!c.checked })),
  );
  const [active, setActive] = useState(0);
  const prefix = usePrefix({ status, theme });

  useKeypress((key) => {
    if (status === 'done') return;
    if (isEnterKey(key)) {
      setStatus('done');
      done(items.filter((i) => i.checked).map((i) => (i.value === undefined ? i.name : i.value)));
    } else if (isUpKey(key)) {
      setActive((active - 1 + items.length) % items.length);
    } else if (isDownKey(key)) {
      setActive((active + 1) % items.length);
    } else if (isSpaceKey(key)) {
      setItems(items.map((it, i) => (i === active ? { ...it, checked: !it.checked } : it)));
    }
  });

  const message = `${prefix ? `${prefix} ` : ''}${chalk.bold(config.message)}`;
  if (status === 'done') return `${message} ${chalk.cyan(toggleSummary(items, states))}`;
  const rows = renderToggleRows(items, active, states);
  const page = usePagination({ items: rows, active, renderItem: ({ item }) => item, pageSize: config.pageSize ?? 7, loop: false });
  return `${message} ${chalk.dim(hint)}\n\n${page}`;
});

/** The toggle prompt. The argument is the old Base class, kept so callers need no change; it is unused. */
export function togglePrompt(_base?: unknown): typeof toggle {
  return toggle;
}

/** Registers `type: 'toggle'` on inquirer once. Safe to call from every prompt site. */
export function registerTogglePrompt(): void {
  const { prompts } = (inquirer.prompt as unknown as { prompts?: Record<string, unknown> });
  if (!prompts || prompts.toggle) return;
  inquirer.prompt.registerPrompt('toggle', toggle as any);
}
