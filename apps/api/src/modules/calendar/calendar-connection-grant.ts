/**
 * INT-02 (ADR-090): one Google grant can serve both mail and the calendar for the same account. A
 * grant is revoked at Google only when nothing else still uses it, so disconnecting mail leaves the
 * calendar working and disconnecting the calendar leaves mail working.
 */

/** Whether the user's mailbox is a live Gmail connection for this Google account. */
export async function mailUsesGoogleAccount(
  prisma: any,
  tenantId: string,
  userId: string,
  providerAccountId: string
): Promise<boolean> {
  const count = await prisma.emailMailbox.count({
    where: {
      tenantId,
      userId,
      scope: 'USER',
      kind: 'GMAIL',
      status: 'ACTIVE',
      oauthAccountId: providerAccountId,
    },
  });
  return count > 0;
}

/** Whether the user's calendar is connected live to this Google account. */
export async function calendarUsesGoogleAccount(
  prisma: any,
  tenantId: string,
  userId: string,
  providerAccountId: string
): Promise<boolean> {
  const count = await prisma.providerConnection.count({
    where: {
      tenantId,
      userId,
      provider: 'GOOGLE',
      providerAccountId,
      status: { not: 'DISCONNECTED' },
    },
  });
  return count > 0;
}
