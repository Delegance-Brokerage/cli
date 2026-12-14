# Changelog

## Versioning policy (0.x)

While the CLI is 0.x, a minor release may add commands, flags, and fields in
`--json` output. It never removes or renames one. A removal or rename waits
for a new API version date and is announced here first. A release that can no
longer work against the live API may be refused with HTTP 426 and an upgrade
command (today that list holds only 0.2.x).

## Unreleased

- `quote start --json` without answers prints `still_needed`: the questions
  the session still needs from you, each with its id and label, after we
  answered what your records, the safe No on hazard questions and closed
  follow-ups cover. `assumptions` names the hazard questions we answered No
  for you. Both are empty on an older server.

## 0.5.2 (2026-12-12)

Listing metadata only; no command changes.

- `mcpName` is `com.delegancebrokerage/insurance`, so the official MCP
  registry lists this stdio server beside the hosted one in one entry.
- The package description leads with free carrier quotes that need no signup
  or API key.

## 0.5.1 (2026-12-08)

Keyless answers that always move an agent forward. Needs `@delegance/sdk` 0.5.0.

- `quote indicative` and `appetite match` print the server's next step:
  the real `quote start` command for that business, free and with no key,
  or a `--naics` ask when the description named no class.
- A best-fit business class reads as assumed, with the other close classes,
  so the agent can confirm it with its user.
- A price range names its basis (the cohort it came from). With too few
  comparable quotes on record the CLI says so and points to the real quote.
- The agent guide calls the indicative step optional and explains an
  assumed class.
- The README opens with the three installs: the Claude Code plugin,
  `npx skills add Delegance-Brokerage/cli`, and `claude mcp add`.
- The skill is `delegance-insurance`, with a description that names the words
  a business owner uses.

## 0.5.0 (2026-12-07)

Every customer action of the Delegance connector, and common jobs as
workflows. Needs `@delegance/sdk` 0.5.0.

- Account actions: one command per action for your own company, the same
  actions and arguments as the Delegance Claude connector. `coverage` (search,
  exclusions, explain, recommend, compare, scenario, costs, relationships),
  `compliance` (check, wc-market), `legal search`, `endorsement` (request,
  list, status), `renewal` (info, proposals), `bor` (status, sign), `team`
  (list, invite, remove, role), `company` (profile, addresses, contacts,
  update, add-subsidiary), `acord` (list, update), `doc` (types, fields,
  details, toc, search, pages, correct), `coi` (analyze, history, check
  save/list/get/rerun), `billing` (status, invoices, financing), `bond` (find,
  suggest, requirements, scan), `quote` (coverages, questions, gaps),
  `meeting schedule` and `portal`. Flags are the action's arguments in kebab
  case; `--args-json` takes them all. `delegance actions` lists them.
- `delegance workflow list|show|run|status|reset`: get-insured,
  coi-for-contract, policy-change, renewal-review, switch-broker, bond, claim,
  add-teammate, pay-premium. A run does the reads, stops before any step that
  acts and prints its exact command; `--confirm <step>` runs it, and the next
  run resumes. Progress is saved per account in `~/.delegance/workflows`.
- `delegance whoami` (the same as `auth status`); `auth status --json` now
  returns its fields as data.
- `delegance quote approve` prints the portal page where a person approves a
  held carrier quote.
- `delegance mcp` serves one tool per account action (the connector's name and
  arguments) plus `workflow_list` and `workflow_run`.
- The commands reference documents every nested command.
- `delegance login` signs you in with one command: it opens your browser,
  you approve the terminal, and the key is stored. `auth login` still works
  and takes the same flags (`--key`, `--paste`, `--no-browser`, `--verbose`,
  `--skip-verify`). Once the server turns it on, a person with no Delegance
  account creates one on the same browser page.
- First run on a terminal: a command that needs a key asks "Sign in with your
  browser? (Y/n)" instead of refusing. Yes signs you in and the command goes
  on. Without a terminal, under `--json` or in CI nothing is asked: exit 3 and
  the `api_key_required` envelope, as before.
- The key-required refusal says "Quotes are free and need no key" only when
  the server says its keyless quote tier is on (`GET /api/v1/keyless/status`,
  1.5 s at most; any failure counts as off). The stdio MCP server's refusal
  follows the same answer.

## 0.4.2 (2026-11-24)

- A saved API key the server refuses no longer blocks a quote. `appetite
  match` and `quote start` tried the saved key and stopped with
  `auth_failed` when it had expired, been revoked, or was not a key the
  server knew. They now run keyless, as they do with no key, and say once
  that the saved key was refused and how to sign in again. Under `--json`
  the envelope carries that line in a new `notices` array. `appetite match`
  also runs keyless when the key cannot use the partner match (no
  `appetite:read` scope, or the partner match is off on that server).
  Commands that need a key (policies, COIs, documents) still stop with
  `auth_failed`.
- `appetite match --description` names the closest business classes when
  it cannot pick one, so you can pass the right one with `--naics`. The
  class itself now comes from a server-side fix: a plain description such
  as "coffee shop" resolves to its NAICS code (722515).

## 0.4.1 (2026-11-11)

- `delegance licensing doctor [--webhook-url <https>] [--listen <port>]`
  and the `licensing_doctor` MCP tool: a self-check of a licensing partner
  integration with your own key. Sandbox only; the test batch sends no
  report email. Exit 1 when a check fails. Needs @delegance/sdk 0.4.1.
- `--json` prints one envelope on four more commands. `config show` printed
  its settings and then a second, empty envelope; the settings are now its
  `data`. `config get <key> --json` returns `data: { key, value }` (value
  `null` when unset) instead of a bare line. `ask <question> --json` and
  `ask query <question> --json` return Orin's answer as `data`; before,
  `ask` printed the answer as text beside `data: null`, and `ask query`
  ignored `--json` because the parent `ask` took the flag. A `--json` given
  to any command above the one that runs now counts.
- `auth login` is shorter. It opens your browser first and prints the link
  only as the fallback, shows the code once ("Check that your browser shows
  this code"), waits on one spinner, and ends on one line: "Logged in as
  <email>. Company: <company name>". If the portal asks you to sign in, it
  brings you back to the same code; you no longer reopen the link. The code
  lifetime is said only when a code expires ("Codes last 10 minutes").
- `auth login --verbose` (or `delegance -v auth login`) adds where the key
  is stored, its company id, access and expiry. `--json` keeps its envelope
  fields, with those lines in `messages`. The email and company name need a
  server from 2026-11; an older one shows the company id instead. Needs
  `@delegance/sdk` 0.4.0 (unpublished).
- `auth status` names the company the login set as the default, and the
  key's access.
- Prompts run on inquirer 13. Pick-one lists (company size, certificate type,
  carrier questions) show a key hint line under the choices. Checklists still
  take only space and Enter.

## 0.4.0 (2026-11-10)

Built for AI coding agents. Quotes need no API key.

- **Management liability.** `quote start --coverage ml` quotes D&O, EPL,
  fiduciary and crime together (Zurich Select Plus through Cowbell, admitted
  Zurich paper); `dno` (or `d&o`), `epl`, `fiduciary` and `crime` quote one
  part. A management liability quote prints a second table by part: limit,
  retention and premium for each, then the total. A submission Cowbell refers
  to Zurich for full underwriting shows as referred, with the reason; a
  broker takes it from there. Needs `@delegance/sdk` 0.4.0.
- `quote start --demo` now follows `--coverage`: `ml` (or one part) shows a
  sample management liability quote by part, `cyber` a sample cyber quote,
  anything else the bakery GL and WC sample. Every carrier is Carrier A, B or
  C and every table says DEMO.

- **Breaking for `--json` scripts:** `--json` now prints one envelope,
  `{ "ok": true, "schema": "delegance.cli.v1", "command": "...", "data": <the old payload> }`,
  or on failure `{ "ok": false, "error": { "code", "message", "missing", "fix", ... }, "exitCode" }`.
  The old payload moved under `data`. For this one release,
  `DELEGANCE_JSON_ENVELOPE=0` prints the bare payload as 0.3.x did. Prod logs
  show no caller outside Delegance on 0.3.x, which is why this ships as a
  minor release.
- Every command takes `--json`; human text goes to stderr under it.
- Exit codes name the failure: 2 usage (the missing flags are in
  `error.missing`), 3 needs a key or a verified email, 4 rate limited, 5 not
  found, 6 unavailable. `delegance agent-guide` lists them.
- No command prompts without a terminal, under `--json`, or in CI. It fails
  with exit 2 and names the flag instead.
- `delegance agent-guide`: a compact usage guide written for an LLM.
- Keyless quotes (server switch `KEYLESS_QUOTE_TIER_ENABLED`): with no API
  key, `appetite match`, `quote indicative`, `quote needs`, `quote start`,
  `quote submit`, `quote status` and `doc upload --quote` run on the keyless
  tier, rate-limited by an anonymous install id kept in
  `~/.delegance/install-id`.
- `quote needs` lists what a quote still needs and the documents that answer
  it, for your agent to find with your permission. `quote start
  --agent-answers <file>` takes what it found; those answers are labelled
  agent-supplied and cited on the quote.
- `delegance signup` carries the newest keyless quote into the new account:
  the business details fill the signup and the account binds that same quote.
- `delegance mcp`: a stdio MCP server with the same tools and tiers.
- Servicing commands (COIs, policies, claims, documents) without a key fail
  with `error.code: api_key_required` and the one command that fixes it.
- Every request names the driving agent when the CLI can tell
  (`X-Delegance-Agent`, e.g. `claude-code`), the install id, and a
  `User-Agent` with both.

## 0.3.4 (unpublished)

- `delegance --help` ends with where to get help: "Need help? Email
  support@delegancebrokerage.com or run `delegance feedback`".
- The same line prints on stderr after a server error (5xx), a network
  failure, a timeout, or any error no command caught. A 4xx error still
  prints only its own fix.
- An error no command caught prints its message instead of a Node stack
  trace. Set DEBUG or VERBOSE to see the stack. Ctrl+C in a prompt exits
  130 without a message.
- `quote start` with workers' comp prints one line per insured state saying
  how workers' comp works there. In a monopolistic state such as Ohio, no
  private WC price is requested and the CLI says a broker handles it. `--json`
  output is unchanged apart from the server's additive `wcMarket` field.
- Commands that write (quote submit, bind, claims, COIs, signup) send their
  request once and no longer resend it on a server error or a timeout. If no
  answer comes back, the CLI says the command may have gone through and tells
  you to check before you run it again.
- Reads retry a 429 or 503 after the server's `Retry-After`.
- Every request names the CLI release in `X-Delegance-Client: cli/<version>`
  and the API version in `Delegance-Version: 2026-10-01`.

## 0.3.3 (2026-10-13)

- The headline reads "Best price you can bind now" and counts only quotes
  you can bind online. A cheaper quote that binds through Delegance shows on
  its own line: "Cheaper: CHUBB $2,610/yr, bind through Delegance".
- Each quoted row says how it binds: "Quoted, bind online" or "Quoted, bind
  through Delegance".
- A carrier that could not answer (an outage or server error) reads
  "Carrier unavailable, retry later" and counts as unavailable, not declined.
  This needs a server that reports the outage; an older server's rows still
  read "Declined".
- Answering No to a carrier's underwriting statement warns that the carrier
  will not quote.
- A carrier statement (a declaration such as a terrorism coverage
  disclosure) is shown in full and asked on its own: "Do you accept this
  statement?". It used to sit in the "check every statement that is TRUE for
  your business" list, where an unchecked box meant No and quietly removed
  that carrier from the quote.
- A number question with a carrier range (for example an Accounts
  Receivable limit of 25,000 to 250,000) refuses a value outside it, at the
  prompt and in an `--answers` file, instead of sending one the carrier
  declines.

## 0.3.2 (2026-10-12)

- An `--answers` file matches a carrier option the way you type it: straight
  quotes match curly ones, any dash matches a hyphen, and case and extra
  spaces are ignored. Typing `N/A - This is a "New Business"` now matches
  the carrier's curly-quote option.
- When an answer is not one of the options, the error lists each option in
  quotes, separated by ` | `, so an option with a comma inside reads as one.

## 0.3.0 (2026-10-12)

Includes the unreleased 0.2.2 changes, which never reached npm.

- `delegance signup` shows the Terms of Service, the Privacy Policy, and the
  self-directed placement summary (Terms Section 9A), then asks you to accept.
  Without a terminal, pass `--accept-terms`. The server records the version you
  accepted and the time.
- `delegance verify --accept-terms` finishes a signup started by an older CLI,
  or one whose Terms changed while it waited.
- New `delegance terms` shows the current Terms; `delegance terms accept`
  records your acceptance of the current version. A bind can require it.
- `delegance bind` prints a one-line self-directed placement notice.
  `--broker-review` binds nothing and prints how to ask a licensed broker to
  review the quote first. With `--json` it prints one JSON document.
- Against a server that has no Terms step yet, signup still works and skips
  the prompt.
- Quote results compare prices within one coverage: a "Best price per
  coverage" block replaces the single cheapest line, and real quotes print a
  bind command for each coverage's best price.
- Coverage codes print as plain names (CGL becomes General Liability). The
  table shows limits, deductible, and the coverage start date when the server
  sends them. `--json` output stays raw.
- A referred quote shows "Referred to an underwriter" or "Needs more info",
  and carrier reasons print under the table.
- `delegance bind` prints the pay-over-time offer and lender terms when
  financing is available.
- Every hint that names a command repeats the form you ran, so `npx` users
  see `npx -y @delegance/cli <cmd>`.
- Checkbox prompts say only "space to select, Enter to continue" and ignore
  the a and i keys, so one stray key cannot flip every answer.

Servers running the Terms step refuse signups from CLI 0.2.x. Update with
`npm install -g @delegance/cli@latest`.

## 0.2.1

- `--demo` uses generic carrier names.

## 0.2.0

- First public release.
