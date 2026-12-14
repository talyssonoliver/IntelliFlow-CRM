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
 * The revoke is one HTTP call, held to this deadline inside the lock; the transaction around it is
 * allowed longer, so the lock is never given up while the call is still the one we are waiting for.
 * When the deadline passes the outcome is unknown: the transaction ends with nothing revoked as far
 * as we know, and a connect that lands next re-checks its token with Google under the same lock
 * (`assertGrantTokenLive`) before it stores it.
 */
const REVOKE_DEADLINE_MS = 10_000;
const REVOKE_TRANSACTION_MS = 30_000;

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('revoke deadline passed')), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Called by a connect under the grant lock, before it stores a refresh token as active: Google must
 * still accept the token. A grant revoked after the code was exchanged (by a disconnect that found no
 * other holder) leaves a token Google refuses; storing it would show a connected account that cannot
 * work. Nothing is stored then and the user connects again.
 */
export async function assertGrantTokenLive(
  client: { refresh?: (refreshToken: string, now: Date) => Promise<unknown> } | null | undefined,
  refreshToken: string,
  now: Date = new Date()
): Promise<void> {
  if (!client?.refresh) return;
  try {
    await client.refresh(refreshToken, now);
  } catch {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        'AUTH_FAILED: Google no longer accepts this sign-in (it may have been withdrawn while connecting). Connect again.',
    });
  }
}

/**
 * Best effort: runs `revoke` only when the grant is not in use. The check and the revoke run under the
 * account's grant lock, the same one a connect takes before it activates a token for the account, so
 * the two never interleave. A failed check or a failed revoke is swallowed (the check failing means
 * unsure, so nothing is revoked). Returns whether it was revoked.
 */
export async function revokeGoogleGrantUnlessInUse(
  prisma: any,
  tenantId: string,
  ref: GoogleAccountRef,
  revoke: () => Promise<unknown>
): Promise<boolean> {
  try {
    return await prisma.$transaction(
      async (tx: any) => {
        await lockGoogleGrant(tx, {
          providerAccountId: ref.providerAccountId,
          accountAddress: ref.accountAddress,
        });
        if (await googleGrantInUse(tx, tenantId, ref)) return false;
        await withDeadline(Promise.resolve().then(revoke), REVOKE_DEADLINE_MS);
        return true;
      },
      { timeout: REVOKE_TRANSACTION_MS }
    );
  } catch {
    return false;
  }
}
