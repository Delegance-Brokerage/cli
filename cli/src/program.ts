/**
 * Builds the `delegance` command tree. The bin entry parses argv against it;
 * tests inspect it without running any command.
 *
 * Agent contract (docs: `delegance agent-guide`):
 *   - every command takes --json and then prints ONE envelope on stdout
 *     (utils/envelope.ts), with human text on stderr;
 *   - no command prompts without a terminal (utils/prompt-guard.ts);
 *   - exit codes name the failure class (EXIT in utils/envelope.ts);
 *   - every command has a tier in the shared table (access-tiers.ts).
 */

import { Command, Option } from 'commander';
import { CLI_VERSION } from './version';
import { supportLine } from './support';
import { createAuthCommand, createLoginCommand, createWhoamiCommand, loginWithBrowser } from './commands/auth';
import { createCompanyCommand } from './commands/company';
import { createDocumentCommand } from './commands/document';
import { createChatCommand } from './commands/chat';
import { createQuoteCommand } from './commands/quote';
import { createPolicyCommand } from './commands/policy';
import { createCOICommand } from './commands/coi';
import { createSOVCommand } from './commands/sov';
import { createAppetiteCommand } from './commands/appetite';
import { createCapabilitiesCommand, createCheckCommand } from './commands/capabilities';
import { createLeadCommand } from './commands/lead';
import { createKnowledgeCommand } from './commands/knowledge';
import { createOnboardingCommand } from './commands/onboarding';
import { createUsageCommand } from './commands/usage';
import { createKeysCommand } from './commands/keys';
import { createConfigCommand } from './commands/config';
import { createSignupCommand, createVerifyCommand } from './commands/signup';
import { createFeedbackCommand } from './commands/feedback';
import { createLicensingCommand } from './commands/licensing';
import { createAgentGuideCommand } from './commands/agent-guide';
import { createMcpCommand } from './commands/mcp';
import { getApiKey, migrateLegacyConfigKey } from './utils/config';
import { createTermsCommand } from './commands/terms';
import { registerMinimalCheckbox } from './utils/checkbox-prompt';
import { registerTogglePrompt } from './utils/toggle-prompt';
import { canPrompt, guardPrompts } from './utils/prompt-guard';
import { beforeKeyedCommand } from './utils/first-run-login';
import { failWith } from './utils/client';
import { cliCommandTier } from './access-tiers';
import { beginCommand, finalizeEnvelope, wantsJson } from './utils/envelope';
import { createBillingCommand, createBindCommand, createPayCommand, createBondCommand, createClaimCommand } from './commands/commerce';
import { attachActionCommands, createActionsCommand } from './actions/build';
import { addQuoteApproveCommand } from './commands/handoff';
import { createWorkflowCommand } from './commands/workflow';

/** The one command without --json: the stdio MCP server owns stdout. */
export const JSON_EXEMPT_COMMAND = 'mcp';

/** `quote start`, `bind`: the path under the root, by primary names. */
export function commandPath(cmd: Command): string {
  const names: string[] = [];
  for (let c: Command | null = cmd; c && c.parent; c = c.parent) names.unshift(c.name());
  return names.join(' ');
}

/**
 * True when `--json` was passed to the command or any command above it.
 * Commander gives a flag to the nearest ancestor that declares it, so in
 * `ask query <q> --json` the runnable parent `ask` takes it and `query` reads
 * false.
 */
export function jsonFlagged(cmd: Command): boolean {
  for (let c: Command | null = cmd; c; c = c.parent) if (c.opts().json) return true;
  return false;
}

/** Every command at every depth, root excluded. */
export function allCommands(root: Command): Command[] {
  const out: Command[] = [];
  const walk = (c: Command) => c.commands.forEach((sub) => { out.push(sub); walk(sub); });
  walk(root);
  return out;
}

/** True when the command runs an action of its own (a leaf, or a group like `terms`). */
export function isRunnable(cmd: Command): boolean {
  return cmd.commands.length === 0 || Boolean((cmd as unknown as { _actionHandler?: unknown })._actionHandler);
}

export function createProgram(): Command {
  registerMinimalCheckbox();
  registerTogglePrompt();
  guardPrompts();
  const program = new Command();

  program
    .name('delegance')
    .description('Business insurance from the terminal: carrier appetite, instant quotes, binding, certificates (COIs), policies and claims. Quotes need no API key.')
    .version(CLI_VERSION)
    // Root options are read only BEFORE the subcommand. Without this the root
    // --json swallowed every subcommand's own --json flag.
    .enablePositionalOptions()
    .option('-v, --verbose', 'Enable verbose output')
    .option('--json', 'Output in JSON format')
   // Root help only: subcommand help stays about the subcommand.
    .addHelpText('after', () => [
      '',
      'AI coding agent? Run "delegance agent-guide": --json on every command, no prompts without a terminal,',
      'documented exit codes. Quotes (appetite, indicative, real carrier quotes) need no API key.',
      '',
      supportLine(),
    ].join('\n'))
    // Before any command: move a key an older CLI left in plaintext
    // config.json into the 0600 credentials file (never prints the key).
    // Then, for a keyed command with no key: offer the browser login on a
    // terminal, or ask the server whether quotes are free before the refusal.
    .hook('preAction', async (_root, action) => {
      // `mcp` owns stdout for JSON-RPC: no envelope, even with DELEGANCE_JSON=1.
      const json = action.name() !== JSON_EXEMPT_COMMAND && wantsJson(jsonFlagged(action));
      const path = commandPath(action);
      beginCommand(path, json);
      migrateLegacyConfigKey();
      await beforeKeyedCommand(
        { hasKey: Boolean(getApiKey()), tier: cliCommandTier(path), commandPath: path, canPrompt: canPrompt() },
        {
          // The same error handling as `delegance login`: a failed device
          // create, poll or browser step ends in the auth error envelope.
          login: async () => {
            try {
              await loginWithBrowser(true, Boolean(program.opts().verbose));
            } catch (err) {
              failWith('Authentication failed', err);
            }
          },
        },
      );
    })
    // A command that finished without printing its own document still owes
    // the --json caller an envelope. A no-op otherwise.
    .hook('postAction', () => {
      finalizeEnvelope(Number(process.exitCode ?? 0));
    });

  program.addCommand(createAgentGuideCommand());
  program.addCommand(createSignupCommand());
  program.addCommand(createVerifyCommand());
  program.addCommand(createLoginCommand());
  program.addCommand(createAuthCommand());
  program.addCommand(createWhoamiCommand());
  program.addCommand(createCompanyCommand());
  program.addCommand(createDocumentCommand());
  program.addCommand(createChatCommand());
  program.addCommand(createQuoteCommand());
  program.addCommand(createPolicyCommand());
  program.addCommand(createCOICommand());
  program.addCommand(createSOVCommand());
  program.addCommand(createAppetiteCommand());
  program.addCommand(createCapabilitiesCommand());
  program.addCommand(createCheckCommand());
  program.addCommand(createLeadCommand());
  program.addCommand(createKnowledgeCommand());
  program.addCommand(createOnboardingCommand());
  program.addCommand(createUsageCommand());
  program.addCommand(createKeysCommand());
  program.addCommand(createBindCommand());
  program.addCommand(createPayCommand());
  program.addCommand(createBillingCommand());
  program.addCommand(createBondCommand());
  program.addCommand(createClaimCommand());
  program.addCommand(createLicensingCommand());
  program.addCommand(createFeedbackCommand());
  program.addCommand(createTermsCommand());
  program.addCommand(createConfigCommand());
  program.addCommand(createMcpCommand());
  program.addCommand(createWorkflowCommand());
  program.addCommand(createActionsCommand());
  // The customer actions (endorsements, renewals, BOR, team, company facts,
  // documents, coverage, COI checks, invoices...): one command each, built
  // from the hosted tools' published arguments (cli/src/actions).
  attachActionCommands(program);
  const quote = program.commands.find((c) => c.name() === 'quote');
  if (quote) addQuoteApproveCommand(quote);

  // Every runnable command takes --json, including the ones that print only
  // status lines: their envelope carries those lines as `messages`. `mcp` is
  // the exception: it speaks JSON-RPC on stdout, so an envelope would corrupt it.
  for (const cmd of allCommands(program)) {
    if (cmd.name() === JSON_EXEMPT_COMMAND) continue;
    if (isRunnable(cmd) && !cmd.options.some((o) => o.long === '--json')) {
      cmd.addOption(new Option('--json', 'Output one JSON envelope on stdout'));
    }
  }

  return program;
}
