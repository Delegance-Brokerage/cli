/**
 * Renders the CLI commands reference page from the live command tree, so
 * the docs cannot list a command or flag the CLI does not have.
 *
 * Regenerate with:  npx tsx cli/scripts/gen-command-docs.ts
 * A unit test fails when the checked-in page drifts from this output.
 */

import type { Command, Option } from 'commander';

/** Worked examples, keyed by command path. Every path must exist. */
export const EXAMPLES: Record<string, string[]> = {
  'agent-guide': ['# The usage guide for an AI coding agent', 'delegance agent-guide'],
  mcp: ['# Add Delegance to Claude Code as an MCP server (quotes need no API key)', 'claude mcp add delegance -- npx -y @delegance/cli mcp'],
  'quote needs': [
    '# What a GL + workers comp quote needs, and which documents answer it (no API key)',
    'delegance quote needs --coverage gl,wc --json',
  ],
  'quote indicative': [
    '# Appetite plus an indicative premium range; never bindable (no API key)',
    'delegance quote indicative --coverage gl --state TX --description "commercial bakery" --json',
  ],
  login: [
    '# Approve this terminal in the portal (opens your browser)',
    'delegance login',
    '',
    '# Or store a key created in the portal',
    'delegance login --key dlg_xxxxxxxx_sk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  ],
  'auth login': ['# The same command as "delegance login"', 'delegance auth login'],
  'auth status': ['delegance auth status'],
  'auth refresh': ['# Extend a CLI key to 90 days from now', 'delegance auth refresh'],
  'doc upload': [
    'delegance doc upload "./policies/*.pdf" --type policy --wait',
  ],
  'doc reprocess': ['delegance doc reprocess <document-id> --wait'],
  'appetite match': [
    'delegance appetite match --state CA --industry "commercial bakery" --coverage general_liability,workers_comp',
    '',
    '# Return the job id and check it later',
    'delegance appetite match --state TX --naics 541511 --no-wait',
    'delegance appetite status <job-id>',
  ],
  'lead create': [
    'delegance lead create --name "Riverbend Bakery" --email owner@riverbend.example --state TX --external-id crm-4411',
  ],
  'knowledge search': ['delegance knowledge search "general liability limits"'],
  'usage daily': ['delegance usage daily --from 2026-09-01 --to 2026-09-22 --meter api_requests'],
  'keys create': ['delegance keys create "CI uploader" --scopes read,write --expires-in-days 90'],
  'onboarding wait': ['delegance onboarding wait documents_pending --timeout 900000'],
  signup: [
    '# Prompts for anything you leave out, then waits for the email click',
    'delegance signup --email you@acmebakery.com --business "Acme Bakery" --industry "commercial bakery" --size 2-10',
  ],
  verify: ['# Resume after Ctrl-C, or re-send the email', 'delegance verify --resend'],
  'quote start': [
    '# Try the whole flow on sample data first; nothing is sent',
    'delegance quote start --demo',
    '',
    '# Real quotes: general liability + workers comp, answering the questions interactively',
    'delegance quote start --coverage gl,wc',
    '',
    '# Scripted: answers from a file, results as JSON',
    'delegance quote start --coverage pl --answers answers.json --json',
  ],
  'quote handoff': ['delegance quote handoff <submission-id>'],
  'quote status': ['delegance quote status <submission-id> --wait'],
  bind: ['delegance bind <submission-id> <offer-id>'],
  pay: ['# List payment requests, then open a Stripe checkout link', 'delegance pay', 'delegance pay <payment-id>'],
  'bond quote': ['delegance bond quote --state TX --bond "notary"'],
  'claim file': ['delegance claim file --description "Pipe burst in the stockroom" --date 2026-09-20'],
  feedback: [
    '# Report what just failed, with its name, exit code, and trace id attached',
    'delegance bug "quote submit hung on the delivery question" --include-last',
    'delegance feedback "Let me pick a policy start date" --type idea',
  ],
};

/** Escape characters MDX would read as JSX or an expression. */
function mdxText(text: string): string {
  return text.replace(/[<>{}]/g, (c) => `\\${c}`);
}

function cell(text: string): string {
  return mdxText(text).replace(/\|/g, '\\|');
}

function optionRow(opt: Option): string {
  // A repeatable option defaults to [], and String([]) is empty: print no default then.
  const shown = opt.defaultValue === undefined || typeof opt.defaultValue === 'boolean' ? '' : String(opt.defaultValue);
  const def = shown ? ` (default: \`${shown}\`)` : '';
  // A pipe in flags (`<yes|no>`) would end the table cell inside the code span.
  return `| \`${opt.flags.replace(/\|/g, '\\|')}\` | ${cell(opt.description ?? '')}${def} |`;
}

function renderLeaf(path: string, cmd: Command, out: string[]): void {
  out.push(`### \`${path}\``, '');
  if (cmd.aliases().length) out.push(`Alias: ${cmd.aliases().map(a => `\`${a}\``).join(', ')}`, '');
  out.push(mdxText(cmd.description()), '');
  out.push('```bash', `delegance ${path} ${cmd.usage()}`.trimEnd(), '```', '');

  const examples = EXAMPLES[path];
  if (examples) out.push('```bash', ...examples, '```', '');

  const options = cmd.options.filter(o => o.long !== '--help');
  if (options.length) {
    out.push('| Flag | Description |', '|------|-------------|', ...options.map(optionRow), '');
  }
}

/** A group that also runs on its own (`billing`, `licensing licensee`). */
function hasOwnAction(cmd: Command): boolean {
  return Boolean((cmd as unknown as { _actionHandler?: unknown })._actionHandler);
}

/** A command, then every command under it (`coi check save`). */
function renderTree(path: string, cmd: Command, out: string[]): void {
  renderLeaf(path, cmd, out);
  for (const sub of cmd.commands) renderTree(`${path} ${sub.name()}`, sub, out);
}

export function renderCommandReference(program: Command): string {
  const out: string[] = [
    '{/* Generated by cli/scripts/gen-command-docs.ts from the live command tree. Do not edit by hand. */}',
    '',
    '# Commands Reference',
    '',
    `Every \`delegance\` command, generated from the CLI itself (v${program.version()}). Every command but \`mcp\` takes \`--json\` and then prints one envelope (\`delegance agent-guide\` documents it and the exit codes). Quotes need no API key.`,
    '',
  ];

  for (const top of program.commands) {
    out.push('---', '', `## \`${top.name()}\``, '');
    if (top.aliases().length) out.push(`Alias: ${top.aliases().map(a => `\`${a}\``).join(', ')}`, '');
    out.push(mdxText(top.description()), '');

    if (top.commands.length === 0 || hasOwnAction(top)) renderLeaf(top.name(), top, out);
    for (const sub of top.commands) renderTree(`${top.name()} ${sub.name()}`, sub, out);
  }

  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

/** Every command path in the tree, e.g. "doc upload". */
export function commandPaths(program: Command): string[] {
  const paths: string[] = [];
  const walk = (path: string, cmd: Command) => {
    paths.push(path);
    for (const sub of cmd.commands) walk(`${path} ${sub.name()}`, sub);
  };
  for (const top of program.commands) {
    if (top.commands.length === 0 || hasOwnAction(top)) paths.push(top.name());
    for (const sub of top.commands) walk(`${top.name()} ${sub.name()}`, sub);
  }
  return paths;
}
