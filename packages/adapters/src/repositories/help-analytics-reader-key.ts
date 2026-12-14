/**
 * Reader guards for help-search analytics (IFC-304).
 *
 * A no-result term is only shown on the dashboard once several DIFFERENT readers
 * searched it, so one person repeating a name never reaches it. To count readers
 * without keeping who they are, a reader's searches of a term write one guard row (in
 * the existing dedup table): `reader:<hash of tenant+term>:<reader key>`. The reader key
 * is a keyed hash made by the API (HMAC over tenant, term and user, with a subkey derived
 * from a server-only secret), so it cannot be computed from a member id without that secret,
 * and the same person has an unrelated key for every term: rows cannot be linked across terms.
 * The row expires 90 days after the reader's LAST search, as stored terms do, and a later search
 * moves it forward, so a reader counts in any window they searched in.
 */

import { createHash } from 'node:crypto';

/**
 * Prefix shared by the reader guards of one term in one tenant, and (when given) one key
 * fingerprint: `reader:<term hash>:<key id>:`.
 */
export function readerGuardPrefix(
  tenantId: string,
  normalizedTerm: string,
  readerKeyId?: string
): string {
  const termHash = createHash('sha256')
    .update(`${tenantId}\u0000${normalizedTerm}`)
    .digest('hex')
    .slice(0, 24);
  const keySegment = readerKeyId ? `${readerKeyId.slice(0, 16)}:` : '';
  return `reader:${termHash}:${keySegment}`;
}

/** `reader:<term hash>:<key id>:<reader key>`; with no key id the segment is `-`. */
export function readerGuardKey(
  tenantId: string,
  normalizedTerm: string,
  readerKey: string,
  readerKeyId = '-'
): string {
  return `${readerGuardPrefix(tenantId, normalizedTerm, readerKeyId)}${readerKey.slice(0, 64)}`;
}
