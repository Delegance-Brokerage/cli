#!/usr/bin/env node
/**
 * Delegance CLI
 *
 * Command-line interface for the Delegance Brokerage platform.
 *
 * Usage:
 *   delegance agent-guide         # How an AI agent drives this CLI
 *   delegance quote needs --coverage gl --json
 *   delegance quote start --coverage gl ...   # real carrier quotes, no API key
 *   delegance login               # Sign in with your browser
 *   delegance appetite match ...  # Which carriers will write a risk
 */

import { CommanderError } from 'commander';
import { createProgram } from '../program';
import { installLastCommandRecorder } from '../utils/last-command';
import { reportUncaughtError } from '../support';
import { installEnvelopeExit, commanderFailure, guessCommandFromArgv, throwOnParseErrors } from '../utils/entry';
import { beginCommand, wantsJson } from '../utils/envelope';

// Every exit, however a command ends, closes the --json envelope first.
installEnvelopeExit();

// An error no command caught gets the support line, not a bare stack trace.
const onUncaught = (err: unknown) => process.exit(reportUncaughtError(err));
process.on('uncaughtException', onUncaught);
process.on('unhandledRejection', onUncaught);

// Before parsing: a parse error (unknown option, missing flag) fires before
// any command's preAction, and still owes a --json caller an envelope.
const guessed = guessCommandFromArgv(process.argv);
beginCommand(guessed, guessed !== 'mcp' && wantsJson(process.argv.includes('--json')));

const program = createProgram();
// Parse errors (unknown command or option, missing flag) become usage errors: exit 2, flag named.
throwOnParseErrors(program);
// Remembers the last command (name, exit code, trace id) for `delegance feedback --include-last`.
installLastCommandRecorder(program);

// Show help if no command provided
if (process.argv.length === 2) {
  program.outputHelp();
}

program.parseAsync(process.argv).catch((err: unknown) => {
  if (err instanceof CommanderError) process.exit(commanderFailure(err));
  process.exit(reportUncaughtError(err));
});
