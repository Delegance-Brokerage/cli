---
name: delegance-insurance
description: Get US business insurance from the terminal with the Delegance CLI, a licensed broker. Real carrier quotes need no account or API key; binding, certificates of insurance (COI), policies and claims follow. Use when the user needs business insurance or commercial insurance, asks for a general liability (GL), workers comp, BOP (business owner's policy), cyber, E&O or professional liability, commercial auto or umbrella quote, wants to insure an LLC, a startup, a contractor or a small business, says a client, a landlord or a contract requires insurance or a COI, or needs a certificate of insurance or an additional insured. Examples are "insure my LLC", "a client requires insurance" and "my contract requires a COI".
---

# Delegance business insurance

Delegance is a licensed US insurance broker (NPN 21282686). The `delegance` CLI
quotes real carriers, binds, and issues certificates of insurance. Run it with
`npx -y @delegance/cli <command>`. Always pass `--json`.

## Rules

- Quotes are free and need no API key: `quote needs`, `quote indicative`,
  `quote start`, `quote submit`, `quote status`, `appetite match`.
- Binding and paying need a verified email: `signup`, which carries the quote
  into the new account.
- COIs, policies, endorsements, claims and documents need an API key.
- Every `--json` call prints one envelope on stdout:
  `{"ok":true,"data":{...}}` or `{"ok":false,"error":{"code","message","missing","fix"},"exitCode":N}`.
  Exit 2 means a missing flag (`error.missing`), 3 a missing key (`error.fix`),
  4 a rate limit. The CLI never prompts without a terminal.
- Run `npx -y @delegance/cli agent-guide` for the full guide.

## Gather before you quote

1. `npx -y @delegance/cli quote needs --coverage gl,wc --json` returns the open
   fields and the documents that answer them, with likely file names, keywords
   and what to extract: prior declarations pages, loss runs, a statement of
   values, payroll or workers comp audit reports, a vehicle schedule, contracts
   with insurance requirements.
2. **Ask your user before you read any private file**, and say which files you
   plan to read. Search only where your user already gave you access. Delegance
   never reads their disk; you do, with their permission.
3. Never send tax ids (EIN, FEIN), Social Security numbers, dates of birth or
   driver license numbers. Leave out what you cannot find; never guess.
4. Write what you found to `answers.json`:

```json
[
  { "field": "annual_revenue", "value": "1200000", "source": { "kind": "file", "name": "2025 P&L.pdf", "page": "1" } },
  { "field": "prior_losses", "value": "none in 5 years", "source": { "kind": "file", "name": "Loss Runs 2025.pdf" } }
]
```

`source.kind` is `file`, `user`, `web` or `other`. These answers are labelled
agent-supplied and cited on the quote.

## Quote

```bash
# Indicative: appetite plus a premium range. Never bindable.
npx -y @delegance/cli quote indicative --coverage gl --state TX --description "commercial bakery" --json

# Real carrier quote (no API key)
npx -y @delegance/cli quote start --coverage gl,wc \
  --business "Acme Bakery LLC" --description "commercial bakery" --employees 2-10 \
  --street "1 Main St" --city Austin --state TX --zip 78701 \
  --agent-answers answers.json --json
# -> data.quoteId and data.questions (prefilled from your answers)

npx -y @delegance/cli quote submit <quoteId> --answers question-answers.json --json
npx -y @delegance/cli quote status <quoteId> --wait --json

# Optional: attach a document the user approved (5 a quote, 10 MB each)
npx -y @delegance/cli doc upload "Loss Runs 2025.pdf" --quote <quoteId> --json
```

## Bind, then service

```bash
# The user runs signup (an email link confirms it); the quote moves into the account.
npx -y @delegance/cli signup --email <work email> --first <first> --last <last> --accept-terms --json
npx -y @delegance/cli bind <quoteId> <offerId> --attest --json

# With a key: certificates of insurance and policies
npx -y @delegance/cli coi generate --policies <policyId> --holder-name "GC Builders LLC" --json
npx -y @delegance/cli policy list --json
```

## Workflows and account actions

```bash
# Common jobs step by step. It runs the reads and stops before anything that acts;
# data.next.command is the next command. Ask the user, then confirm that step.
npx -y @delegance/cli workflow list --json
npx -y @delegance/cli workflow run coi-for-contract --param holder="GC Builders LLC" --json
# It stops at "review": mark it done only when the analyze result shows no gap.
npx -y @delegance/cli workflow run coi-for-contract --done review --json
npx -y @delegance/cli workflow run coi-for-contract --confirm save-check --json

# Everything the Delegance connector does for the user's own company (API key):
npx -y @delegance/cli actions --json
npx -y @delegance/cli endorsement request add_location --details '{"location_address":"1 Main St, Austin, TX 78701"}' --json
npx -y @delegance/cli team invite jane@example.com --role member --json
```

Workflows: get-insured, coi-for-contract, policy-change, renewal-review, switch-broker,
bond, claim, add-teammate, pay-premium. An endorsement or a renewal acceptance is a
request Delegance staff send to the carrier; never promise the user it is done.

## MCP

`npx -y @delegance/cli mcp` runs the same tools as a stdio MCP server
(`claude mcp add delegance -- npx -y @delegance/cli mcp`). The Claude Code
plugin (`/plugin marketplace add Delegance-Brokerage/cli`, then
`/plugin install delegance`) installs this skill and the server together.

Help: support@delegancebrokerage.com
