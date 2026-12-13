/**
 * Reading a calendar credential whose token cannot be decrypted (AES-GCM failure after a key change
 * or a restored row). The field encryption extension throws on a top-level read of such a row, so
 * every path that must still work on it (reconnect, disconnect, the sync deciding what to mark) goes
 * through here:
 * - `readCredentialOrBlank` returns the row without its token (null) instead of throwing, so the
 *   caller can replace or retire it; the old token is simply not revoked.
 * - `keyOpensAnotherCredential` tells an isolated failure (this row is damaged) from a key outage
 *   (the deploy's key opens nothing): only real ciphertext that decrypts counts, since the extension
 *   passes a stored value that does not start with "v1:" through unchanged.
 */
import { CREDENTIAL_PUBLIC_FIELDS } from './calendar-connection-grant';
import { isDecryptFailure } from '../email/mailbox-undecryptable';

const PROBE_CANDIDATES = 10;

/** True when real ciphertext of another stored credential (calendar, or mailbox) decrypts with this key. */
export async function keyOpensAnotherCredential(prisma: any, excludeId: string): Promise<boolean> {
  const tables = ['providerConnection', 'emailMailbox'] as const;
  for (const table of tables) {
    // `select: { id }` returns no encrypted field, so nothing is decrypted while picking candidates.
    const candidates: Array<{ id: string }> = await prisma[table].findMany({
      where: {
        id: { not: excludeId },
        status: 'ACTIVE',
        refreshToken: { startsWith: 'v1:' },
      },
      select: { id: true },
      orderBy: { updatedAt: 'desc' },
      take: PROBE_CANDIDATES,
    });
    for (const { id } of candidates) {
      try {
        const row = await prisma[table].findFirst({ where: { id } });
        const token: unknown = row?.refreshToken;
        if (typeof token === 'string' && !token.startsWith('v1:')) return true;
      } catch (error) {
        if (!isDecryptFailure(error)) throw error;
      }
    }
  }
  return false;
}

/**
 * The credential with its decrypted token, or, when the token cannot be decrypted, the same row with
 * `refreshToken: null` (logged by id and error class only). Any other failure still throws.
 */
export async function readCredentialOrBlank<T extends { refreshToken: string | null }>(
  db: any,
  where: { id: string; tenantId: string },
  log: Pick<Console, 'warn'> = console
): Promise<T | null> {
  try {
    return (await db.providerConnection.findFirst({ where })) as T | null;
  } catch (error) {
    if (!isDecryptFailure(error)) throw error;
    log.warn('[calendar] credential token cannot be decrypted: it will be replaced, not revoked', {
      connectionId: where.id,
      cause: (error as Error).name,
    });
    const row = await db.providerConnection.findFirst({
      where,
      select: CREDENTIAL_PUBLIC_FIELDS,
    });
    return row ? ({ ...row, refreshToken: null } as T) : null;
  }
}
