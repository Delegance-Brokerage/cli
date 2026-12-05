/**
 * `quote start --demo --scripted`: the demo plays itself, for a screen
 * recording. Each screen is a real inquirer prompt drawn on the terminal; the
 * keys come from a script instead of the keyboard, one at a time with a short
 * pause, so the recording shows the same screens and the same cursor moves a
 * person would see. Nothing waits on a person, so it also runs with no
 * terminal.
 */

import { PassThrough } from 'node:stream';
import inquirer from 'inquirer';
import { togglePrompt } from './toggle-prompt';

export type ScriptKey = 'up' | 'down' | 'space' | 'enter' | `type:${string}`;

const KEY_BYTES: Record<string, string> = {
  up: '\u001b[A',
  down: '\u001b[B',
  space: ' ',
  enter: '\r',
};

/** The bytes a terminal sends for each scripted key. Exported for tests. */
export function keyBytes(key: ScriptKey): string[] {
  if (key.startsWith('type:')) return [...key.slice('type:'.length)];
  return [KEY_BYTES[key]];
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

export interface ScriptedPrompt {
  /** Draws one screen and answers it with the next queued keys (Enter when the queue is empty). */
  prompt: (questions: Record<string, unknown>[]) => Promise<Record<string, any>>;
  /** Adds screens' worth of keys to the end of the queue. */
  queue: (screens: ScriptKey[][]) => void;
}

export function createScriptedPrompt(
  opts: { pauseMs: number; output?: NodeJS.WritableStream },
): ScriptedPrompt {
  const screens: ScriptKey[][] = [];
  const input = new PassThrough();
  const promptModule = inquirer.createPromptModule({ input, output: opts.output ?? process.stdout } as any);
  promptModule.registerPrompt('toggle', togglePrompt() as any);

  const press = async (keys: ScriptKey[]): Promise<void> => {
    // A beat on the fresh screen before the first key, so a viewer can read it.
    await sleep(opts.pauseMs * 2);
    for (const key of keys) {
      for (const b of keyBytes(key)) {
        input.write(b);
        // eslint-disable-next-line no-await-in-loop -- one key at a time, on camera
        await sleep(key.startsWith('type:') ? opts.pauseMs / 2 : opts.pauseMs);
      }
    }
  };

  return {
    prompt: (questions) => {
      const answer = promptModule(questions as any) as Promise<Record<string, any>>;
      press(screens.shift() ?? ['enter']).catch(() => undefined);
      return answer;
    },
    queue: (more) => { screens.push(...more); },
  };
}
