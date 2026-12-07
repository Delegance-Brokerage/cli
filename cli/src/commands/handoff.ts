/**
 * `quote approve`: approving a held carrier quote needs a person signed in to
 * the portal, never an API key, because it authorizes a submission to a
 * carrier. The command prints the page where that person approves it, with
 * no call to the API. (Instant quotes bind with `delegance bind`.)
 */
import { Command } from 'commander';
import { getBaseUrl } from '../utils/config';
import { PORTAL_URL } from '../utils/client';
import { isJsonMode } from '../utils/envelope';
import { info, json, line } from '../utils/output';

/**
 * The portal origin a person signs in to. DELEGANCE_PORTAL_URL wins. The
 * default base URL is the portal itself, so a base URL is used as the portal
 * only when it is not an API host (`api.` or `api-`); an API host gets the
 * canonical portal.
 */
export function portalOrigin(baseUrl: string = getBaseUrl(), env: NodeJS.ProcessEnv = process.env): string {
  for (const candidate of [env.DELEGANCE_PORTAL_URL, baseUrl]) {
    if (!candidate) continue;
    try {
      const u = new URL(candidate);
      if (candidate === env.DELEGANCE_PORTAL_URL || !/^api[.-]/i.test(u.hostname)) return u.origin;
    } catch { /* not a URL: try the next */ }
  }
  return PORTAL_URL;
}

export function approvalHandoff(jobIds: string[], baseUrl?: string, env?: NodeJS.ProcessEnv): { approveIn: 'portal'; url: string; jobIds: string[]; why: string } {
  return {
    approveIn: 'portal',
    url: `${portalOrigin(baseUrl, env)}/portal/quotes`,
    jobIds,
    why: 'Approving a carrier quote sends it on to the carrier, so a person signed in to the portal approves it. An API key cannot.',
  };
}

export function addQuoteApproveCommand(quote: Command): void {
  quote
    .command('approve')
    .description('Approve a held carrier quote: prints the portal page where you approve it')
    .argument('[jobIds...]', 'Carrier quote job ids, from "delegance quote list"')
    .action((jobIds: string[] = []) => {
      const h = approvalHandoff(jobIds);
      if (isJsonMode()) {
        json(h);
        return;
      }
      line(h.why);
      info(`Approve it here: ${h.url}`);
    });
}
