/**
 * Keyless quotes this machine started, kept in ~/.delegance/quotes/<id>.json
 * (0600, directory 0700). The quote token is the only handle on a keyless
 * quote, and `delegance signup` reads the business details back so the
 * person never retypes them when the quote moves into their new account.
 */

import * as fs from 'fs';
import * as path from 'path';
import { delegranceHome } from './install-id';

export interface StoredBusiness {
  name?: string;
  description?: string;
  employees?: string;
  street?: string;
  city?: string;
  state?: string;
  zip?: string;
  website?: string;
  phone?: string;
  email?: string;
}

export interface KeylessQuoteRecord {
  quoteId: string;
  quoteToken: string;
  coverages: string[];
  business: StoredBusiness;
  createdAt: string;
  /** Set once a signup carried this quote into an account. */
  claimedAt?: string;
  /** The company that signup created: a keyless workflow run resumes only under its key. */
  claimedCompanyId?: string;
}

const ID_RE = /^[0-9a-f-]{36}$/i;

function dir(env?: NodeJS.ProcessEnv): string {
  return path.join(delegranceHome(env), 'quotes');
}

export function saveKeylessQuote(record: KeylessQuoteRecord, env?: NodeJS.ProcessEnv): void {
  if (!ID_RE.test(record.quoteId)) return;
  fs.mkdirSync(dir(env), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir(env), `${record.quoteId}.json`), JSON.stringify(record, null, 2), { mode: 0o600 });
}

export function loadKeylessQuote(quoteId: string, env?: NodeJS.ProcessEnv): KeylessQuoteRecord | null {
  if (!ID_RE.test(quoteId)) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir(env), `${quoteId}.json`), 'utf8')) as KeylessQuoteRecord;
  } catch {
    return null;
  }
}

export function listKeylessQuotes(env?: NodeJS.ProcessEnv): KeylessQuoteRecord[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir(env)).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .map((n) => loadKeylessQuote(n.replace(/\.json$/, ''), env))
    .filter((r): r is KeylessQuoteRecord => r !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The newest quote no signup has carried yet: what `delegance signup` carries by default. */
export function latestUnclaimedQuote(env?: NodeJS.ProcessEnv): KeylessQuoteRecord | null {
  return listKeylessQuotes(env).find((q) => !q.claimedAt) ?? null;
}

export function markQuoteClaimed(quoteId: string, companyId: string, env?: NodeJS.ProcessEnv): void {
  const record = loadKeylessQuote(quoteId, env);
  if (record) saveKeylessQuote({ ...record, claimedAt: new Date().toISOString(), claimedCompanyId: companyId }, env);
}
