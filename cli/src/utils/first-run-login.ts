/**
 * First run on a terminal: a keyed command with no key asks
 * "Sign in with your browser? (Y/n)" instead of refusing. Yes runs the browser
 * login and the command goes on with the new key; No falls through to the
 * usual refusal. Without a terminal, under --json or in CI nothing is asked
 * and the refusal (exit 3, api_key_required) stays byte for byte the same.
 *
 * On the refusal path the root preAction also asks the server whether the
 * keyless tier is on, so the sync refusal (failKeyRequired) can say "Quotes
 * are free" only when that is true.
 *
 * Spec: docs/superpowers/specs/2026-11-10-cli-one-step-login-design.md D4, D5.
 */

import inquirer from 'inquirer';
import type { AccessTier } from '../access-tiers';
import { EXIT } from './envelope';
import { isPromptExit } from '../support';
import { keylessTierEnabled } from './keyless-status';

export interface BrowserLoginDecision {
  hasKey: boolean;
  tier: AccessTier | undefined;
  commandPath: string;
  canPrompt: boolean;
}

/** `auth`, `whoami` (the same as `auth status`) and `keys` explain their own no-key state, so they never ask. */
function explainsOwnNoKeyState(commandPath: string): boolean {
  return /^(auth|keys|whoami)(\s|$)/.test(commandPath);
}

/** True when the command should offer the browser login before it runs. */
export function shouldOfferBrowserLogin(d: BrowserLoginDecision): boolean {
  return !d.hasKey && d.tier === 'servicing' && !explainsOwnNoKeyState(d.commandPath) && d.canPrompt;
}

/** True when the command is about to refuse for a missing key and the refusal needs the status probe. */
export function shouldProbeKeylessStatus(d: Omit<BrowserLoginDecision, 'canPrompt'>): boolean {
  return !d.hasKey && (d.tier === 'servicing' || d.tier === 'identity') && !/^(auth|whoami)(\s|$)/.test(d.commandPath);
}

export interface FirstRunDeps {
  /** The browser login. Returns once the key is stored; exits on a refusal. */
  login: () => Promise<void>;
  /** Defaults to an inquirer confirm. */
  confirm?: () => Promise<boolean>;
}

async function askSignIn(): Promise<boolean> {
  const { signIn } = await inquirer.prompt([
    { type: 'confirm', name: 'signIn', message: 'Sign in with your browser?', default: true },
  ]);
  return Boolean(signIn);
}

/**
 * Runs in the root preAction, after beginCommand. Offers the browser login
 * when shouldOfferBrowserLogin says so; otherwise, on the refusal path, waits
 * for the keyless status probe. Ctrl-C in the prompt exits 130.
 */
export async function beforeKeyedCommand(d: BrowserLoginDecision, deps: FirstRunDeps): Promise<void> {
  if (shouldOfferBrowserLogin(d)) {
    let yes: boolean;
    try {
      yes = await (deps.confirm ?? askSignIn)();
    } catch (err) {
      if (isPromptExit(err)) process.exit(EXIT.interrupted);
      throw err;
    }
    if (yes) {
      await deps.login();
      return;
    }
  }
  if (shouldProbeKeylessStatus(d)) await keylessTierEnabled();
}
