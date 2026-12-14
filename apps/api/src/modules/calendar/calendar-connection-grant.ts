/**
 * INT-02 (ADR-090): one Google grant can serve both mail and the calendar for the same account.
 * Google's revoke withdraws the whole user-and-app grant, not one token, so a token is given back
 * only when nothing else in the tenant still holds a token for the same Google account. Every
 * revoke and giveBack on a Google token goes through this file.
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

/**
 * The Google account's grant is activated (a connect stores a token for it) and given back (a revoke)
 * under these locks, so a revoke cannot take the grant of a connect that is landing, and a connect
 * cannot land between the check for other holders and the revoke. The OAuth client is shared by every
 * tenant, so the grant is too: the keys name the Google account only (its immutable id, and its
 * address, which a credential saved before the id existed is matched by), never a tenant. Every caller
 * takes the keys it knows, in one fixed order, so two callers that know different keys still meet on
 * the one they share. Held to the end of the transaction.
 */
export async function lockGoogleGrant(
  tx: any,
  account: { providerAccountId?: string | null; accountAddress?: string | null }
): Promise<void> {
  const keys: string[] = [];
  if (account.providerAccountId) keys.push(`google-grant:sub:${account.providerAccountId}`);
  const address = account.accountAddress?.trim().toLowerCase();
  if (address) keys.push(`google-grant:addr:${address}`);
  if (keys.length === 0) throw new Error('A Google grant cannot be locked without an account');
  for (const key of keys.sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
  }
}

/** One user's calendar connect, reconnect and disconnect run one at a time (held to the end of the transaction). */
export async function lockCalendarUser(tx: any, tenantId: string, userId: string): Promise<void> {
  const key = `calendar-connection:${tenantId}:${userId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
}

export interface GoogleAccountRef {
  /** Google's immutable account id (`sub`), when known. */
  providerAccountId: string | null | undefined;
  /** The verified address, used when an id is missing on either side. */
  accountAddress: string | null | undefined;
  /** A provider connection that is being retired and must not count (already DISCONNECTED anyway). */
  excludeConnectionId?: string;
  /** A mailbox that is being disconnected and must not count. */
  excludeMailboxId?: string;
  /**
   * The calendar connection a disconnect ended, and the generation it ended: when that row has since
   * been connected again (a newer generation, not disconnected) on this same account, the grant is in use.
   */
  endedGeneration?: { calendarConnectionId: string; generation: number };
}

/**
 * Which rows hold this Google account: the same id, or (when the row has no id) the same address.
 * With no id of our own, the address alone decides. Null when the account cannot be told apart.
 */
function accountMatch(
  idColumn: string,
  ref: GoogleAccountRef
): Array<Record<string, unknown>> | null {
  const id = ref.providerAccountId || null;
  const address = ref.accountAddress?.trim().toLowerCase() || null;
  if (!id && !address) return null;
  const byAddress = { equals: address, mode: 'insensitive' };
  const any: Array<Record<string, unknown>> = [];
  if (id) any.push({ [idColumn]: id });
  if (address) {
    // A row with its own id that differs is another account; a row without one is matched by address.
    any.push(id ? { [idColumn]: null, accountAddress: byAddress } : { accountAddress: byAddress });
  }
  return any;
}

/**
 * Whether any Gmail mailbox (the user's own or the company's, any status but DISCONNECTED) or any
 * provider connection (any status but DISCONNECTED), in this tenant or any other, still holds a token for this
 * Google account. When the account cannot be identified (no id and no address) the answer is true:
 * when unsure, nothing is revoked.
 */
export async function googleGrantInUse(
  prisma: any,
  tenantId: string,
  ref: GoogleAccountRef
): Promise<boolean> {
  const mailMatch = accountMatch('oauthAccountId', ref);
  const calendarMatch = accountMatch('providerAccountId', ref);
  if (!mailMatch || !calendarMatch) return true;
  const mailboxes = await prisma.emailMailbox.count({
    where: {
      tenantId,
      kind: 'GMAIL',
      status: { not: 'DISCONNECTED' },
      ...(ref.excludeMailboxId ? { id: { not: ref.excludeMailboxId } } : {}),
      OR: mailMatch,
    },
  });
  if ((mailboxes ?? 0) > 0) return true;
  const connections = await prisma.providerConnection.count({
    where: {
      tenantId,
      provider: 'GOOGLE',
      status: { not: 'DISCONNECTED' },
      ...(ref.excludeConnectionId ? { id: { not: ref.excludeConnectionId } } : {}),
      OR: calendarMatch,
    },
  });
  if ((connections ?? 0) > 0) return true;
  if (ref.endedGeneration && ref.providerAccountId) {
    const reconnected = await prisma.calendarConnection.count({
      where: {
        id: ref.endedGeneration.calendarConnectionId,
        tenantId,
        status: { not: 'DISCONNECTED' },
        generation: { gt: ref.endedGeneration.generation },
        connection: { providerAccountId: ref.providerAccountId },
      },
    });
    if ((reconnected ?? 0) > 0) return true;
  }
  return otherTenantsHoldGrant(prisma, tenantId, ref);
}

/**
 * The OAuth client is shared by every tenant, so the same Google account in another tenant shares this
 * grant. Row-level security hides those rows, so a SECURITY DEFINER function answers (true or false only).
 * Anything but a clear "false", including an error, counts as in use.
 */
async function otherTenantsHoldGrant(
  prisma: any,
  tenantId: string,
  ref: GoogleAccountRef
): Promise<boolean> {
  try {
    const rows: Array<{ in_use: boolean | null }> | undefined = await prisma.$queryRaw`
      SELECT google_grant_in_use_elsewhere(
        ${ref.providerAccountId || null}, ${ref.accountAddress?.trim() || null}, ${tenantId}
      ) AS in_use`;
    return rows?.[0]?.in_use !== false;
  } catch {
    return true;
  }
}

/**
 * A revoke that was sent and has not been seen to finish blocks every activation of the account for this
 * long. Past it the call is certainly over (or never reached Google), so a connect may go on.
 */
export const REVOKE_STALE_MS = 5 * 60_000;

/** The markers that name this Google account: by its id, or by its address (a marker may carry only one). */
function markerMatch(account: {
  providerAccountId?: string | null;
  accountAddress?: string | null;
}): Array<Record<string, unknown>> {
  const any: Array<Record<string, unknown>> = [];
  if (account.providerAccountId) any.push({ providerAccountId: account.providerAccountId });
  const address = account.accountAddress?.trim().toLowerCase();
  if (address) any.push({ accountAddress: address });
  return any;
}

/**
 * Records that a Google grant is to be given back. Google's revoke ends the whole grant of the user and
 * app, in every tenant, so nothing in a request calls it: a background job does, later, after checking
 * under the grant lock that no connection holds the grant (google-grant-revocations.ts). A failure to
 * record is only logged: the grant then stays, which is the safe side.
 */
export async function scheduleGoogleGrantRevocation(
  prisma: any,
  tenantId: string,
  account: { providerAccountId?: string | null; accountAddress?: string | null },
  refreshToken: string | null | undefined
): Promise<boolean> {
  const match = markerMatch(account);
  if (!refreshToken || match.length === 0) return false;
  try {
    await prisma.$transaction(
      async (tx: any) => {
        await lockGoogleGrant(tx, account);
        await tx.googleGrantRevocation.create({
          data: {
            tenantId,
            providerAccountId: account.providerAccountId || null,
            accountAddress: account.accountAddress?.trim().toLowerCase() || null,
            refreshToken,
          },
        });
      },
      { timeout: 10_000 }
    );
    return true;
  } catch (error) {
    console.warn(
      '[calendar] could not record the grant revocation',
      (error as Error | undefined)?.name
    );
    return false;
  }
}

/**
 * Whether a revoke of this account is waiting or under way, in any tenant (adoption never takes such a
 * grant). An error counts as pending (unsure: not adopted).
 */
export async function hasPendingRevocation(
  tx: any,
  account: { providerAccountId?: string | null; accountAddress?: string | null }
): Promise<boolean> {
  if (markerMatch(account).length === 0) return false;
  try {
    const rows: Array<{ pending: boolean | null }> | undefined = await tx.$queryRaw`
      SELECT google_grant_revocation_pending(
        ${account.providerAccountId || null}, ${account.accountAddress?.trim() || null}
      ) AS pending`;
    return rows?.[0]?.pending === true;
  } catch {
    return true;
  }
}

/**
 * Called by every activation of a token for the account (calendar connect, mailbox connect), inside its
 * transaction and under the grant lock: a revoke that is under way (sent, outcome not seen), in any
 * tenant, blocks it with a retryable error; markers that are only waiting are cleared, because this
 * connect stores a new token and the grant is in use again. The markers are answered by SECURITY
 * DEFINER functions because row-level security hides other tenants' rows.
 */
export async function prepareGrantActivation(
  tx: any,
  account: { providerAccountId?: string | null; accountAddress?: string | null }
): Promise<void> {
  if (markerMatch(account).length === 0) return;
  const id = account.providerAccountId || null;
  const address = account.accountAddress?.trim() || null;
  const staleBefore = new Date(Date.now() - REVOKE_STALE_MS).toISOString();
  const rows: Array<{ blocks: boolean | null }> | undefined = await tx.$queryRaw`
    SELECT google_grant_revocation_blocks(
      ${id}, ${address}, ${staleBefore}::timestamp
    ) AS blocks`;
  if (rows?.[0]?.blocks === true) {
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'TEMPORARY: The previous sign-in of this Google account is still being given back. Connect again in a minute.',
    });
  }
  await tx.$executeRaw`SELECT google_grant_revocation_cancel(${id}, ${address})`;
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
