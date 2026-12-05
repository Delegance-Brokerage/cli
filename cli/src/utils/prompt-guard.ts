/**
 * The CLI never prompts when nobody can answer. An inquirer prompt with no
 * terminal never resolves: Node empties the event loop and exits 0 with no
 * output, which an agent reads as success. So every prompt goes through this
 * guard. Without a TTY on BOTH stdin and stdout, under --json, or in CI, it
 * throws NonInteractiveError naming the flags that would have answered it,
 * and the command fails with a usage error (exit 2) instead.
 */

import inquirer from 'inquirer';
import { isJsonMode } from './envelope';

export class NonInteractiveError extends Error {
  readonly missing: string[];

  constructor(missing: string[]) {
    super(
      missing.length
        ? `No terminal to ask in. Pass ${missing.join(', ')}.`
        : 'No terminal to ask in. Pass the answers as flags (see --help).',
    );
    this.name = 'NonInteractiveError';
    this.missing = missing;
  }
}

/** True when a person can answer a prompt here. */
export function canPrompt(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isJsonMode()) return false;
  if (env.CI === 'true' || env.CI === '1') return false;
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** `holderName` -> `--holder-name`. Exported for tests. */
export function flagFor(name: string): string {
  return `--${name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/_/g, '-').toLowerCase()}`;
}

function questionNames(questions: unknown): string[] {
  const list = Array.isArray(questions) ? questions : questions && typeof questions === 'object' ? [questions] : [];
  // A question may name its flag (`flag: '--force'`) when the answer's name differs.
  return [...new Set(list
    .map((q) => {
      if (!q || typeof q !== 'object') return undefined;
      const { flag, name } = q as { flag?: unknown; name?: unknown };
      if (typeof flag === 'string' && flag) return flag;
      return typeof name === 'string' && name ? flagFor(name) : undefined;
    })
    .filter((n): n is string => typeof n === 'string'))];
}

const GUARDED = Symbol.for('delegance.promptGuard');

/** Wrap inquirer.prompt once per process. Every command imports the same module. */
export function guardPrompts(): void {
  const original = inquirer.prompt as unknown as ((...args: unknown[]) => unknown) & Record<string | symbol, unknown>;
  if (original[GUARDED]) return;
  const guarded = ((questions: unknown, ...rest: unknown[]) => {
    // An empty question list asks nothing and resolves at once; let it through.
    const asks = Array.isArray(questions) ? questions.length > 0 : !!questions;
    if (asks && !canPrompt()) throw new NonInteractiveError(questionNames(questions));
    return original(questions, ...rest);
  }) as typeof original;
  // Keep registerPrompt, restoreDefaultPrompts and the rest of the prompt
  // module's surface. Inquirer 13's restoreDefaultPrompts swaps in a new
  // `prompts` object, so read it through to the original instead of copying.
  Object.assign(guarded, original);
  Object.defineProperty(guarded, 'prompts', {
    get: () => original.prompts,
    set: (v: unknown) => { original.prompts = v; },
    enumerable: true,
    configurable: true,
  });
  guarded[GUARDED] = true;
  (inquirer as unknown as { prompt: unknown }).prompt = guarded;
}
