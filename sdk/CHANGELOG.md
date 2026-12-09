# Changelog

## Versioning policy (0.x)

While the SDK is 0.x, a minor release may add fields, methods, and routes. It
never removes or renames one. A removal or rename waits for a new API version
date: the server keeps serving the older shape to clients that send the older
`Delegance-Version` for at least 180 days, and both CHANGELOGs announce it.

## Unreleased

- `client.appetite` results say which carriers can price the request
  instantly. Each `carrierResults[]` entry adds `instant` and `instantLines`,
  and the result adds `instantAvailable` and `instantLines`. Lines use the
  coverage type slugs (`general_liability`, `workers_comp`). The fields are
  optional: a deployment that turns the marker off omits them.
- `client.licensing` speaks Licensing API 2.0.0. `Renewal.status` is
  `pending_approval`, `in_flight`, `action_needed`, `completed` or `canceled`.
  `Renewal.note` says where a renewal stands, and `Renewal.actionNeeded`
  (code, message, field, action) replaces `needsInput`. A renewal never
  reports a failure: a hold reads `in_flight` with a note, and there is no
  `failure` field. Event types are `renewal.pending_approval`,
  `renewal.in_flight`, `renewal.action_needed`, `renewal.completed`,
  `renewal.canceled` and `batch.completed`. The licensing module was never in
  a published release, so this removes no published shape.

## 0.5.1

- `client.instantQuotes.start` and `submit` wait up to 240 seconds for an
  answer instead of the 30 second client default. Both routes answer after
  the carriers do, so 20 to 35 seconds is normal, and a 30 second cut-off
  threw `OutcomeUnknownError` on a submit the server went on to file. A
  longer `timeout` you set on the client still applies.

## 0.5.0 (unpublished)

- `client.actions`: the customer actions of the Delegance connector for your
  own company (`POST /api/v1/actions/{name}`): endorsements, renewals, broker
  of record, team, company facts, ACORD form data, document fields and pages,
  coverage questions, COI requirement checks, invoices and financing, bond
  discovery, meetings, the portal link. `run(name, args)` plus one named
  method per action; `ACTION_NAMES` lists them. An action's own refusal
  throws with `code: 'action_failed'`.

## 0.4.1

- `client.licensing.doctor()`: a self-check of a licensing integration with
  your own key. It runs sandbox intake, readiness, the error paths, one
  sandbox batch with the fee approval, the event feed, webhook deliveries
  (pass `webhook.url`), receipts and cleanup, and returns a checklist. The
  test batch sends no report email and nothing runs in live mode.
- `QueueRenewalsInput.sandbox.report`: `false` queues a sandbox batch that
  sends no batch report and stays out of the daily digest.
- `startWebhookReceiver(port)`: a local receiver that answers 2xx only to a
  delivery that verifies under every key it holds, for the doctor.
- `LICENSING_QUESTION_SET_VERSION` and `LICENSING_ATTESTATION_SLUGS`.

## 0.4.0 (2026-11-10)

- `CarrierQuote.parts` (type `CarrierQuotePart`): the priced parts of a
  multi-part quote, each with `part`, `label`, `limit`, `retention` and
  `premium`. Management liability (Zurich Select Plus through Cowbell) prices
  D&O, EPL, Fiduciary and Crime separately; the quote's `premium` is their
  sum. Absent for single-line quotes and on older servers.
- `instantQuotes.start()` accepts the management liability coverages:
  `management_liability` (all four parts), or `executive_liability`,
  `employment_practices`, `fiduciary_liability`, `crime` for one part.
- `instantQuotes.start()` returns `wcMarket` (types `WcMarket`,
  `WcMarketState`) when workers' comp is requested: each insured state's
  workers' comp market, and whether a private WC price was requested. When
  every state is monopolistic (only the state fund writes WC, as in Ohio),
  `privateWcQuote` is `skipped` with `reason: monopolistic_state_fund_only`
  and workers' comp goes to a broker for the state fund and Stop Gap
  Employers Liability. Absent for other coverages and on older servers.
- Writes are no longer resent on their own. A POST, PUT, PATCH, or DELETE goes
  out once unless the call is marked idempotent AND carries an
  Idempotency-Key, and only routes whose server replays the first response are
  marked (today: `feedback.submit`). Before this release the SDK resent every
  write on a 5xx, a network error, or its own timeout, which could file a claim
  or a certificate twice.
- A write that times out or loses its connection throws the new
  `OutcomeUnknownError` (`outcome: 'unknown'`, `statusCode: 0`). The server may
  or may not have acted on it; check before you send it again.
- Reads (GET) now also retry a 429 and a 503, waiting for the server's
  `Retry-After` (seconds or an HTTP date) plus jitter. A wait that would pass
  the new `retryDeadlineMs` option (default 60000) ends the retries and throws.
  The exponential backoff for 5xx and network errors is jittered too.
- Every request sends `Delegance-Version: 2026-10-01` (exported as
  `API_VERSION`) and `X-Delegance-Client: sdk/<version>`.
- `createSignup()` and `createDeviceLogin()` accept `headers` and
  `retryDeadlineMs`.
- Errors carry the server's `retryable` flag (`error.retryable`, undefined
  against an older server) beside `code`. v1 API-key routes now send a `code`
  from the new exported `V1_ERROR_CODES` list (type `V1ErrorCode`), such as
  `rate_limited` or `idempotency_in_progress`.
- A request that carries an `Idempotency-Key` and gets `409
  idempotency_in_progress` waits for the server's `Retry-After` and sends the
  same request once more, any method, within `retryDeadlineMs`. The server
  had not run that copy; the resend gets the first answer or the same 409,
  and the route's own dedupe covers a first request that died. It never waits
  twice.

## 0.3.0 (2026-10-12)

Includes the unreleased 0.2.1 changes, which never reached npm.

- `signup.getTerms()` reads the current Terms of Service version and links
  from `GET /api/v1/legal/terms` (public, no key).
- `signup.enroll()` now takes `termsAccepted: true` and `termsVersion`. Servers
  running the Terms step refuse an enrollment without them.
- New `client.terms` module: `get()` and `accept(version)`.
- Quote offers gain optional `limits`, `deductible`, and `effectiveDate`.
- A bind result carries an optional `financing` offer (lender, checkout link,
  terms, disclosure).
- Dependency security patches (esbuild override), inside the current majors.

## 0.2.0

- First public release.
