/**
 * Reading a calendar credential whose token cannot be decrypted (AES-GCM failure after a key change
 * or a restored row). The field encryption extension throws on a top-level read of such a row, so
 * every path that must still work on it (reconnect, disconnect, the sync deciding what to mark) goes
 * through here:
 * - `readCredentialOrBlank` returns the row without its token (null) instead of throwing, so the
 *   caller can replace or retire it; the old token is simply not revoked. Both reads are pinned to one
 *   token version, so a reconnect that lands meanwhile makes the read come back empty (the caller's
 *   compare-and-set then fails) instead of handing the new version over as the one that was damaged.
 * - `keyOpensAnotherCredential` tells an isolated failure (this row is damaged) from a key outage
 *   (the deploy's key opens nothing of this tenant's): only real ciphertext that decrypts counts,
 *   since the extension passes a stored value that does not start with "v1:" through unchanged.
 */
import { CREDENTIAL_PUBLIC_FIELDS } from './calendar-connection-grant';
import { isDecryptFailure } from '../email/mailbox-undecryptable';

/** Candidates read per page while looking for a credential that decrypts. */
const PROBE_PAGE = 25;

/**
 * True when real ciphertext of another credential stored for this tenant decrypts with the configured
 * key: a calendar credential other than `excludeCredentialId`, or any mailbox (a mailbox may share its
 * id with a calendar credential, the backfill copied ids, and holds an independent token).
 *
 * Scoped to one tenant: a credential saved by another tenant says nothing about whether this tenant's
 * tokens were sealed with the key the deploy carries. It pages through all of the tenant's stored
 * tokens until one decrypts, so a run of damaged ones never hides a working one behind them.
 */
export async function keyOpensAnotherCredential(
  prisma: any,
  scope: { tenantId: string; excludeCredentialId: string }
): Promise<boolean> {
  // A mailbox is never excluded: only a calendar credential can be the one being diagnosed.
  return (
    (await tableOpens(prisma, 'providerConnection', scope.tenantId, scope.excludeCredentialId)) ||
    (await tableOpens(prisma, 'emailMailbox', scope.tenantId, null))
  );
}

/** Pages through one table's stored tokens of the tenant until one decrypts. */
async function tableOpens(
  prisma: any,
  table: 'providerConnection' | 'emailMailbox',
  tenantId: string,
  skip: string | null
): Promise<boolean> {
  let after: string | undefined;
  for (;;) {
    const ids = await probePage(prisma, table, tenantId, after);
    if (ids.length === 0) return false;
    for (const id of ids) {
      if (id !== skip && (await decryptsToPlain(prisma, table, tenantId, id))) return true;
    }
    after = ids[ids.length - 1];
  }
}

/** The ids of the next page of the tenant's stored tokens. No encrypted field is selected, so none is decrypted. */
async function probePage(
  prisma: any,
  table: 'providerConnection' | 'emailMailbox',
  tenantId: string,
  after: string | undefined
): Promise<string[]> {
  const page: Array<{ id: string }> = await prisma[table].findMany({
    where: {
      tenantId,
      status: 'ACTIVE',
      refreshToken: { startsWith: 'v1:' },
      ...(after === undefined ? {} : { id: { gt: after } }),
    },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: PROBE_PAGE,
  });
  return page.map((row) => row.id);
}

/** True when the stored token reads back as plain text; a decrypt failure is false, anything else throws. */
async function decryptsToPlain(
  prisma: any,
  table: 'providerConnection' | 'emailMailbox',
  tenantId: string,
  id: string
): Promise<boolean> {
  try {
    const row = await prisma[table].findFirst({ where: { id, tenantId } });
    const token: unknown = row?.refreshToken;
    return typeof token === 'string' && !token.startsWith('v1:');
  } catch (error) {
    if (!isDecryptFailure(error)) throw error;
    return false;
  }
}

/**
 * The credential with its decrypted token, or, when the token cannot be decrypted, the same row with
 * `refreshToken: null` (logged by id and error class only). Any other failure still throws.
 *
 * Pinned to one token version: the caller's own (`where.tokenVersion`), or, when it has none, the
 * version found by a first read of the public fields. Null when the row is gone or has moved to
 * another version since, so a caller that goes on to write with the version it got never writes over a
 * credential it did not read.
 */
export async function readCredentialOrBlank<T extends { refreshToken: string | null }>(
  db: any,
  where: { id: string; tenantId: string; tokenVersion?: number },
  log: Pick<Console, 'warn'> = console
): Promise<T | null> {
  let tokenVersion = where.tokenVersion;
  if (tokenVersion === undefined) {
    const meta = await db.providerConnection.findFirst({
      where: { id: where.id, tenantId: where.tenantId },
      select: CREDENTIAL_PUBLIC_FIELDS,
    });
    if (!meta) return null;
    tokenVersion = meta.tokenVersion as number;
  }
  const pinned = { id: where.id, tenantId: where.tenantId, tokenVersion };
  try {
    return (await db.providerConnection.findFirst({ where: pinned })) as T | null;
  } catch (error) {
    if (!isDecryptFailure(error)) throw error;
    log.warn('[calendar] credential token cannot be decrypted: it will be replaced, not revoked', {
      connectionId: where.id,
      cause: (error as Error).name,
    });
    const row = await db.providerConnection.findFirst({
      where: pinned,
      select: CREDENTIAL_PUBLIC_FIELDS,
    });
    return row ? ({ ...row, refreshToken: null } as T) : null;
  }
}
