/**
 * #1627: a mailbox row whose stored token cannot be decrypted (AES-GCM auth failure after a key
 * change or a restored row) must cost only that mailbox its sync, never the tick for every workspace.
 *
 * The syncs claim a mailbox with a raw query (which decrypts nothing) and then read the row through
 * the encrypting Prisma client; that read is where the failure is thrown. `readClaimedMailbox` reads
 * the row and, on a decrypt failure, marks that one mailbox for reconnect (status ERROR with
 * TOKEN_REVOKED, the state the reconnect card is shown for), clears its lease and logs once with the
 * mailbox id and the error class only. Any other failure (a database error) still throws.
 *
 * Circuit breaker: a wrong or missing PRISMA_FIELD_ENCRYPTION_KEY makes EVERY mailbox fail, and
 * marking them all would disconnect every customer for good, where before fixing the key recovered
 * everything. A mailbox is marked only when the key demonstrably works: another ACTIVE mailbox
 * decrypts fine, and fewer than KEY_FAILURE_THRESHOLD distinct mailboxes failed in this process
 * within KEY_FAILURE_WINDOW_MS. Otherwise nothing is written (the lease runs out, so the mailbox is
 * simply retried later), one key error is logged, and the other claims of the tick skip at once.
 */
export const KEY_FAILURE_THRESHOLD = 3;
export const KEY_FAILURE_WINDOW_MS = 10 * 60_000;
/** After the breaker trips, the rest of the tick skips quietly and the error is not logged again. */
const BREAKER_QUIET_MS = 30_000;
const PROBE_CANDIDATES = 5;

const failedAt = new Map<string, number>();
let trippedUntil = 0;

/** For tests: forget this process's failures and the tripped state. */
export function resetUndecryptableBreaker(): void {
  failedAt.clear();
  trippedUntil = 0;
}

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
 * True only when real ciphertext of another ACTIVE mailbox decrypts with the configured key. The
 * field encryption passes a stored value that does not start with "v1:" through unchanged, so a read
 * that merely succeeds proves nothing: candidates are picked by a raw, non-decrypting prefix check
 * (the token itself is never selected), then one is read through the encrypting client and its
 * token must come back non-null and no longer in the "v1:" form. A deleted candidate, or no
 * ciphertext candidate at all, is "not proven".
 */
async function keyStillWorks(prisma: any, claimId: string): Promise<boolean> {
  // `select: { id }` returns no encrypted field, so nothing is decrypted here (and no secret column is
  // named in raw SQL: the PG-207 architecture guard).
  const candidates: Array<{ id: string }> = await prisma.emailMailbox.findMany({
    where: {
      id: { not: claimId, notIn: [...failedAt.keys()] },
      status: 'ACTIVE',
      refreshToken: { startsWith: 'v1:' },
    },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: PROBE_CANDIDATES,
  });
  for (const { id } of candidates) {
    try {
      const row = await prisma.emailMailbox.findFirst({ where: { id } });
      const token: unknown = row?.refreshToken;
      if (typeof token === 'string' && !token.startsWith('v1:')) return true;
    } catch (error) {
      if (!isDecryptFailure(error)) throw error;
    }
  }
  return false;
}

/** The mailbox's status and credential version; no encrypted field is selected, so none is decrypted. */
async function stateOf(
  prisma: any,
  id: string
): Promise<{ status: string; tokenVersion: number } | null> {
  return prisma.emailMailbox.findFirst({
    where: { id },
    select: { status: true, tokenVersion: true },
  });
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
  if (Date.now() < trippedUntil) return null;
  try {
    return (await prisma.emailMailbox.findFirst({ where: { id: claim.id } })) as T | null;
  } catch (error) {
    if (!isDecryptFailure(error)) throw error;
    const now = Date.now();
    for (const [id, at] of failedAt) if (now - at > KEY_FAILURE_WINDOW_MS) failedAt.delete(id);
    failedAt.set(claim.id, now);
    if (failedAt.size >= KEY_FAILURE_THRESHOLD || !(await keyStillWorks(prisma, claim.id))) {
      trippedUntil = now + BREAKER_QUIET_MS;
      log.error(
        '[email] field encryption key cannot decrypt mailbox tokens: check PRISMA_FIELD_ENCRYPTION_KEY'
      );
      return null;
    }
    // Marked only while the row is still the ACTIVE one that failed: an explicit disconnect or a
    // reconnect meanwhile (status or tokenVersion moved on) stands. The state is read without
    // decrypting, and updateMany returns a count, so nothing is decrypted on the way. The lease must still be ours.
    const state = await stateOf(prisma, claim.id);
    if (state?.status !== 'ACTIVE') return null;
    const { count } = await prisma.emailMailbox.updateMany({
      where: {
        id: claim.id,
        status: 'ACTIVE',
        tokenVersion: state.tokenVersion,
        [leaseColumn]: claim.leaseUntil,
      },
      data: { status: 'ERROR', lastErrorCode: 'TOKEN_REVOKED', [leaseColumn]: null },
    });
    if (count > 0) {
      log.error('[email] mailbox token cannot be decrypted: marked for reconnect', {
        mailboxId: claim.id,
        cause: (error as Error).name,
      });
    }
    return null;
  }
}
