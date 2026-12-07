import { SDK_VERSION } from '@delegance/sdk';
import { currentAgent } from './utils/agent-detect';
import { getInstallId } from './utils/install-id';

/** Kept equal to package.json "version"; a unit test fails on drift. */
export const CLI_VERSION = '0.5.0';

/**
 * `delegance-cli/0.5.0 delegance-sdk/0.5.0 (node v22.1.0; linux) agent/claude-code`.
 * The CLI token comes first: the quote outcome ledger reads only the first
 * product token to tell CLI traffic from a bare SDK caller.
 */
export function cliUserAgent(): string {
  const agent = currentAgent();
  return `delegance-cli/${CLI_VERSION} delegance-sdk/${SDK_VERSION} (node ${process.version}; ${process.platform})${agent ? ` agent/${agent}` : ''}`;
}

/**
 * Passed as `headers` to every SDK client the CLI builds. The SDK sends
 * `X-Delegance-Client: sdk/<version>` by default; this names the CLI instead,
 * so the server can tell CLI traffic apart and gate a broken CLI release.
 * The User-Agent names the CLI first too (the SDK's own default is
 * `delegance-sdk/<v>`); the quote outcome ledger records which one it was.
 *
 * The attribution headers are getters, read when a request is built: the
 * coding agent driving the CLI (X-Delegance-Agent), the anonymous install id
 * (X-Delegance-Install-Id, created on first use) and a User-Agent naming both.
 * Prod counts agent-driven usage from them (docs/features/keyless-quote-tier.md).
 */
export const CLI_CLIENT_HEADERS: Readonly<Record<string, string>> = Object.freeze(
  Object.defineProperties({ 'X-Delegance-Client': `cli/${CLI_VERSION}` } as Record<string, string>, {
    'User-Agent': { enumerable: true, get: cliUserAgent },
    'X-Delegance-Agent': { enumerable: true, get: () => currentAgent() ?? '' },
    'X-Delegance-Install-Id': { enumerable: true, get: () => getInstallId() ?? '' },
  }),
);

/** The same headers as a plain object, for fetch calls the CLI makes itself. */
export function cliHeaders(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(CLI_CLIENT_HEADERS)) if (v) out[k] = v;
  return out;
}
