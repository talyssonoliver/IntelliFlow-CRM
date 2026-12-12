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
} as const;

export interface GoogleAccountRef {
  /** Google's immutable account id (`sub`), when known. */
  providerAccountId: string | null | undefined;
  /** The verified address, used when an id is missing on either side. */
  accountAddress: string | null | undefined;
  /** A provider connection that is being retired and must not count (already DISCONNECTED anyway). */
  excludeConnectionId?: string;
  /** A mailbox that is being disconnected and must not count. */
  excludeMailboxId?: string;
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
 * Best effort: runs `revoke` only when the grant is not in use. A failed check or a failed revoke is
 * swallowed (the check failing means unsure, so nothing is revoked). Returns whether it was revoked.
 */
export async function revokeGoogleGrantUnlessInUse(
  prisma: any,
  tenantId: string,
  ref: GoogleAccountRef,
  revoke: () => Promise<unknown>
): Promise<boolean> {
  try {
    if (await googleGrantInUse(prisma, tenantId, ref)) return false;
    await revoke();
    return true;
  } catch {
    return false;
  }
}
