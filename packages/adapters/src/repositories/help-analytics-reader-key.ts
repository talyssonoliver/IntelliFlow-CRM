/**
 * Reader guards for help-search analytics (IFC-304).
 *
 * A no-result term is only shown on the dashboard once several DIFFERENT readers
 * searched it, so one person repeating a name never reaches it. To count readers
 * without keeping who they are, the first search of a term by a reader writes one
 * guard row (in the existing dedup table): `reader:<hash of tenant+term>:<reader key>`.
 * The reader key is itself a one-way hash made by the API, so neither the term nor
 * the person can be read back from the key. Guards live exactly as long as stored terms.
 */

import { createHash } from 'node:crypto';

/** Prefix shared by every reader guard of one term in one tenant. */
export function readerGuardPrefix(tenantId: string, normalizedTerm: string): string {
  const termHash = createHash('sha256')
    .update(`${tenantId}\u0000${normalizedTerm}`)
    .digest('hex')
    .slice(0, 24);
  return `reader:${termHash}:`;
}

export function readerGuardKey(
  tenantId: string,
  normalizedTerm: string,
  readerKey: string
): string {
  return `${readerGuardPrefix(tenantId, normalizedTerm)}${readerKey.slice(0, 64)}`;
}
