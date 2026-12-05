/**
 * The stock inquirer checkbox lists every key it knows under the choices,
 * toggle-all (a) and invert (i) included. Tester feedback (2026-10-07):
 * toggle-all and invert are noise for a short list and make the prompt
 * confusing. This prompt says only space and Enter, and the a/i keys do
 * nothing, so a stray keypress cannot flip every answer at once.
 *
 * Inquirer 10+ builds prompts as functions (no Base class to extend), and its
 * checkbox takes `shortcuts` and `theme` options for exactly this, so the
 * wrapper only sets those options. A question that passes its own still wins.
 */

import inquirer from 'inquirer';
import chalk from 'chalk';

export const CHECKBOX_HINT = '(space to select, Enter to continue)';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- inquirer's PromptFn is (config: any, context) => Promise<any>
type PromptFn = (config: any, context?: any) => Promise<unknown>;

let registered = false;

export function minimalCheckboxPrompt(base: PromptFn): PromptFn {
  return (config, context) => {
    const theme = config?.theme ?? {};
    return base(
      {
        ...config,
        shortcuts: { all: null, invert: null, ...config?.shortcuts },
        theme: {
          ...theme,
          style: { keysHelpTip: () => chalk.dim(CHECKBOX_HINT), ...theme.style },
        },
      },
      context,
    );
  };
}

/** Swaps the checkbox prompt once, before any command can prompt. */
export function registerMinimalCheckbox(): void {
  if (registered) return;
  const base = inquirer.prompt.prompts?.checkbox;
  if (typeof base !== 'function') return;
  // The prompt module's registerPrompt takes a prompt function; the top-level
  // inquirer.registerPrompt is typed for legacy classes only.
  inquirer.prompt.registerPrompt('checkbox', minimalCheckboxPrompt(base as PromptFn));
  registered = true;
}
