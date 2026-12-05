import { describe, it, expect } from 'vitest';
import { PassThrough } from 'node:stream';
import inquirer from 'inquirer';
import { CHECKBOX_HINT, minimalCheckboxPrompt } from '../utils/checkbox-prompt';
import { isPromptExit } from '../support';

const strip = (s: string): string => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

/** A real inquirer prompt module on fake streams, so keys drive the stock prompts. */
function harness(register: boolean) {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  const output = new PassThrough();
  let screen = '';
  output.on('data', (d) => { screen += d.toString(); });
  const prompt = inquirer.createPromptModule({ input, output } as never);
  if (register) {
    prompt.registerPrompt('checkbox', minimalCheckboxPrompt(prompt.prompts.checkbox as never));
  }
  const type = async (keys: string[]) => {
    for (const k of keys) {
      // eslint-disable-next-line no-await-in-loop -- one key per render
      await new Promise((r) => setTimeout(r, 5));
      input.write(k);
    }
  };
  return { prompt, type, screen: () => strip(screen) };
}

async function pick(keys: string[], register: boolean) {
  const h = harness(register);
  const answer = h.prompt([
    { type: 'checkbox', name: 'picked', message: 'Pick:', choices: ['one', 'two', 'three'] },
  ]);
  await h.type(keys);
  const result = (await answer) as { picked: string[] };
  return { picked: result.picked, screen: h.screen() };
}

describe('minimal checkbox prompt', () => {
  it('shows only the space/Enter hint', async () => {
    const { screen } = await pick(['\r'], true);
    expect(screen).toContain(CHECKBOX_HINT);
    expect(screen).not.toMatch(/\ba all\b/);
    expect(screen).not.toContain('invert');
  });

  it('ignores a and i, and space still selects', async () => {
    const { picked } = await pick(['a', 'i', ' ', '\r'], true);
    expect(picked).toEqual(['one']);
  });

  it('control: the stock prompt lists toggle-all and invert, and a toggles all', async () => {
    const { picked, screen } = await pick(['a', '\r'], false);
    expect(picked).toEqual(['one', 'two', 'three']);
    expect(screen).toMatch(/\ba all\b/);
    expect(screen).toContain('invert');
    expect(screen).not.toContain(CHECKBOX_HINT);
  });

  it('keeps the validate a question passes', async () => {
    const h = harness(true);
    const answer = h.prompt([{
      type: 'checkbox',
      name: 'picked',
      message: 'Pick:',
      choices: ['one', 'two'],
      validate: (input: readonly unknown[]) => input.length > 0 || 'Select at least one',
    }]);
    await h.type(['\r', ' ', '\r']);
    expect(((await answer) as { picked: string[] }).picked).toEqual(['one']);
    expect(h.screen()).toContain('Select at least one');
  });
});

describe('inquirer 13 prompt types the commands use', () => {
  it('select picks the highlighted choice value', async () => {
    const h = harness(false);
    const answer = h.prompt([{
      type: 'select',
      name: 'size',
      message: 'Size:',
      choices: [{ name: 'Small', value: 's' }, { name: 'Large', value: 'l' }],
    }]);
    await h.type(['\u001b[B', '\r']);
    expect(((await answer) as { size: string }).size).toBe('l');
  });

  it('Ctrl+C rejects with an error isPromptExit recognizes', async () => {
    const h = harness(true);
    const answer = h.prompt([{ type: 'confirm', name: 'ok', message: 'Sure?' }]);
    const settled = answer.then(() => null, (e: unknown) => e);
    await h.type(['\u0003']);
    const err = await settled;
    expect(err).toBeInstanceOf(Error);
    expect(isPromptExit(err)).toBe(true);
  });
});
