/**
 * #1627: a mailbox row whose stored token cannot be decrypted (AES-GCM auth failure after a key
 * change or a restored row) must cost only that mailbox its sync, never the tick for every workspace.
 *
 * The syncs claim a mailbox with a raw query (which decrypts nothing) and then read the row through
 * the encrypting Prisma client; that read is where the failure is thrown. `readClaimedMailbox` reads
 * the row and, on a decrypt failure, marks that one mailbox for reconnect (status ERROR with
 * TOKEN_REVOKED, the state the reconnect card is shown for), clears its lease and logs once with the
 * mailbox id and the error class only. Any other failure (a database error) still throws.
 */

/** The lease column each sync takes the mailbox with. */
export type MailboxLeaseColumn = 'syncLockedUntil' | 'lockedUntil' | 'calendarLockedUntil';

/** True for a failure to decrypt a stored field (the extension's own errors, or Node's GCM check). */
export function isDecryptFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return (
    message.startsWith('[field-encryption]') ||
    message.includes('Unsupported state or unable to authenticate data') ||
    message.includes('Invalid initialization vector') ||
    message.includes('Invalid authentication tag length')
  );
}

interface MailboxClaimRef {
  id: string;
  leaseUntil: Date;
}

/**
 * Reads the claimed mailbox row. Returns null when the row is gone, or when its token could not be
 * decrypted (it is then marked and released here: the caller just moves on to the next mailbox).
 */
export async function readClaimedMailbox<T>(
  prisma: any,
  claim: MailboxClaimRef,
  leaseColumn: MailboxLeaseColumn,
  log: Pick<Console, 'error'> = console
): Promise<T | null> {
  try {
    return (await prisma.emailMailbox.findFirst({ where: { id: claim.id } })) as T | null;
  } catch (error) {
    if (!isDecryptFailure(error)) throw error;
    // updateMany returns a count, never the row, so nothing is decrypted on the way back. Only while
    // this worker still holds the lease: another worker's state stands.
    await prisma.emailMailbox.updateMany({
      where: { id: claim.id, [leaseColumn]: claim.leaseUntil },
      data: { status: 'ERROR', lastErrorCode: 'TOKEN_REVOKED', [leaseColumn]: null },
    });
    log.error('[email] mailbox token cannot be decrypted: marked for reconnect', {
      mailboxId: claim.id,
      cause: (error as Error).name,
    });
    return null;
  }
}
