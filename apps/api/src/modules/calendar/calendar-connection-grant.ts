/**
 * INT-02 (ADR-090): the calendar's Google credential, and the one check a connect makes on it.
 * Aurora never cancels a Google grant (owner 15/12/2026, the rule #1654 set for mailboxes): a
 * disconnect only deletes our stored token. The grant is shared by mail and calendar and by every
 * tenant, so the user ends it in their own Google account.
 */

import { TRPCError } from '@trpc/server';

/**
 * What a nested `connection` include may load: never the token. The field encryption extension decrypts
 * top-level reads only, so a nested token would be ciphertext; the token is read with its own query.
 */
export const CREDENTIAL_PUBLIC_FIELDS = {
  id: true,
  tenantId: true,
  provider: true,
  status: true,
  accountAddress: true,
  providerAccountId: true,
  grantedScopes: true,
  tokenVersion: true,
  lastErrorCode: true,
} as const;

/** The code on a credential whose stored token could not be decrypted: the status line must not say ON. */
export const TOKEN_UNREADABLE = 'TOKEN_UNREADABLE';

/** One user's calendar connect, reconnect and disconnect run one at a time (held to the end of the transaction). */
export async function lockCalendarUser(tx: any, tenantId: string, userId: string): Promise<void> {
  const key = `calendar-connection:${tenantId}:${userId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
}

/**
 * Called by a connect BEFORE its transaction (a network call never runs inside one): Google must still
 * accept the token it was just given. A token Google refuses (revoked, or the sign-in withdrawn) is a
 * reconnect; a rate limit or an outage proves nothing about the token, so it is a retryable error and
 * nothing is stored either way.
 */
export async function assertGrantTokenLive(
  client: { refresh?: (refreshToken: string, now: Date) => Promise<unknown> } | null | undefined,
  refreshToken: string,
  now: Date = new Date()
): Promise<void> {
  if (!client?.refresh) return;
  try {
    await client.refresh(refreshToken, now);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'RATE_LIMITED' || code === 'CONNECT_FAILED') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'TEMPORARY: Google could not confirm the sign-in just now. Try again in a minute.',
      });
    }
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'AUTH_FAILED: Google no longer accepts this sign-in (it may have been withdrawn while connecting). Connect again.',
    });
  }
}
