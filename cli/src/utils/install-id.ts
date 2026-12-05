/**
 * The anonymous install id: `dlgi_` plus 32 random hex characters, made once
 * per machine and kept in ~/.delegance/install-id (0600). It carries no PII.
 * The keyless quote tier rate-limits by it, and every API call sends it so
 * prod can count agent-driven usage by machine.
 *
 *   DELEGANCE_INSTALL_ID     use this id instead (must match the format)
 *   DELEGANCE_NO_INSTALL_ID  send none; keyless quoting then refuses
 *   DELEGANCE_HOME           where the ~/.delegance files live (tests)
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { INSTALL_ID_RE } from '../access-tiers';

export function delegranceHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DELEGANCE_HOME || path.join(os.homedir(), '.delegance');
}

let cached: string | null | undefined;

/** The install id, created on first use. Null when disabled or the disk refused. */
export function getInstallId(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.DELEGANCE_NO_INSTALL_ID) return null;
  const override = (env.DELEGANCE_INSTALL_ID ?? '').trim().toLowerCase();
  if (override) return INSTALL_ID_RE.test(override) ? override : null;
  if (cached !== undefined) return cached;
  const dir = delegranceHome(env);
  const file = path.join(dir, 'install-id');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (INSTALL_ID_RE.test(existing)) {
      cached = existing;
      return existing;
    }
  } catch {
    // not made yet
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = `dlgi_${randomBytes(16).toString('hex')}`;
    fs.writeFileSync(file, `${id}\n`, { mode: 0o600 });
    cached = id;
    return id;
  } catch {
    cached = null;
    return null;
  }
}

/** Test seam. */
export function resetInstallIdCache(): void {
  cached = undefined;
}
