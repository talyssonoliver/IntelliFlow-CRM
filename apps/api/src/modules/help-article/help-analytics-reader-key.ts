/**
 * The reader key of a help-search analytics write (IFC-304).
 *
 * A no-result term is shown on the dashboard only once several DIFFERENT readers searched it, so
 * the store keeps one guard row per reader and term. The key in that row must not identify the
 * reader, and must not let someone join one reader's rows across terms:
 *
 *   key = HMAC-SHA256( subkey, JSON[tenantId, term, userId] )
 *   subkey = HKDF-SHA256( PRISMA_FIELD_ENCRYPTION_KEY (first key), info "help-analytics-reader-v1" )
 *
 * - The TERM is inside the HMAC, so the same person has an unrelated key for every term: the
 *   rows cannot be linked to build a search history.
 * - The secret is the server's, so without it a member id cannot be hashed to find that member's
 *   key (a plain hash of a UUID could be matched against the member list).
 * - The subkey is derived with a label of its own, so this use is separate from the field
 *   encryption that the same secret protects. No new secret is required: that variable is
 *   already mandatory in production (packages/db client refuses to start without it).
 *
 * With no secret (a local setup), no key is made: the search still counts, but no reader is
 * recorded, so the term is never shown. Fail closed, never a guessable key.
 */

import { createHmac, hkdfSync } from 'node:crypto';

/** Domain-separation label of the derived subkey. Change it and every reader count restarts. */
export const READER_KEY_LABEL = 'help-analytics-reader-v1';

/** Label of the fingerprint: an HMAC of a fixed text under the subkey, never the key itself. */
const KEY_ID_LABEL = 'help-analytics-reader-key-id';

const subkeys = new Map<string, Buffer>();

function currentSecret(env: NodeJS.ProcessEnv): string | undefined {
  // PRISMA_FIELD_ENCRYPTION_KEY may hold a rotation list "new,old": the first one is current.
  return env.PRISMA_FIELD_ENCRYPTION_KEY?.split(',')[0]?.trim() || undefined;
}

/**
 * Short fingerprint of the key the reader keys are made with (8 hex characters of an HMAC of a
 * fixed label under the derived subkey; the key cannot be recovered from it). It sits in the guard
 * key, so after the secret is rotated only guards made under the new key are counted: the counts
 * restart from zero and never add readers of the old key to those of the new one.
 */
export function helpAnalyticsReaderKeyId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = currentSecret(env);
  if (!secret) return undefined;
  return createHmac('sha256', subkeyOf(secret)).update(KEY_ID_LABEL).digest('hex').slice(0, 8);
}

function subkeyOf(secret: string): Buffer {
  let key = subkeys.get(secret);
  if (!key) {
    key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), READER_KEY_LABEL, 32));
    subkeys.set(secret, key);
  }
  return key;
}

export function helpAnalyticsReaderKey(
  tenantId: string,
  normalizedTerm: string,
  userId: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const secret = currentSecret(env);
  if (!secret) return undefined;
  return createHmac('sha256', subkeyOf(secret))
    .update(JSON.stringify([tenantId, normalizedTerm, userId]))
    .digest('hex');
}
