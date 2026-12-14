/**
 * INT-02 (ADR-090): one Google grant can serve both mail and the calendar for the same account.
 * Google's revoke withdraws the whole user-and-app grant, not one token, so a token is given back
 * only when nothing else in the tenant still holds a token for the same Google account. Every
 * revoke and giveBack on a Google token goes through this file.
 */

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
 * under this one lock, so a revoke cannot take the grant of a connect that is landing, and a connect
 * cannot land between the check for other holders and the revoke. Per tenant and Google account; held
 * to the end of the transaction.
 */
export async function lockGoogleGrant(
  tx: any,
  tenantId: string,
  account: { providerAccountId?: string | null; accountAddress?: string | null }
): Promise<void> {
  const who = account.providerAccountId || account.accountAddress?.trim().toLowerCase() || '';
  const key = `google-grant:${tenantId}:${who}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`;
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

/** The revoke is one HTTP call; the transaction around it is held open only that long. */
const REVOKE_TRANSACTION_MS = 20_000;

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
        await lockGoogleGrant(tx, tenantId, {
          providerAccountId: ref.providerAccountId,
          accountAddress: ref.accountAddress,
        });
        if (await googleGrantInUse(tx, tenantId, ref)) return false;
        await revoke();
        return true;
      },
      { timeout: REVOKE_TRANSACTION_MS }
    );
  } catch {
    return false;
  }
}
