/**
 * INT-02 (round 10): gives Google grants back, from the background and never from a request.
 *
 * Google's revoke ends the whole grant of a user and app, in every tenant, and cannot be taken back. A
 * disconnect only records a marker (calendar-connection-grant.ts, scheduleGoogleGrantRevocation); this job
 * does the rest, one marker at a time:
 *
 * 1. Under the account's grant lock, in a short transaction: if any calendar or mailbox connection holds
 *    the grant (any tenant) the marker is cleared and nothing is revoked. Otherwise the marker becomes
 *    REVOKING, and the lock is released.
 * 2. The revoke is sent with no lock and no transaction open, bounded by a deadline.
 * 3. The marker is removed once the call has ended. If it did not end in time the marker stays REVOKING:
 *    every connect for the account is refused (retryably) until REVOKE_STALE_MS has passed, so a token
 *    stored meanwhile can never be the one a late revoke takes away.
 *
 * A connect that stores a token clears waiting markers in its own transaction, so a reconnect always
 * wins over a revoke that has not started. The job runs inside the existing background tick, only when a
 * marker exists; it calls no deployed URL.
 */
import { REVOKE_STALE_MS, googleGrantInUse, lockGoogleGrant } from './calendar-connection-grant';
import { errorCause } from '../email/mail-sync-report';
import type { MailboxTransports } from '../email/mailbox-transport';

/** How long the revoke call is waited for. */
export const REVOKE_CALL_DEADLINE_MS = 15_000;
const BATCH = 20;

export interface GrantRevocationDeps {
  prisma: any;
  transports: MailboxTransports;
  now: () => Date;
  /** Only the markers of this tenant (a manual or test run); every tenant's when omitted. */
  onlyTenantId?: string;
  /** How long the revoke call is waited for; REVOKE_CALL_DEADLINE_MS when omitted. */
  revokeDeadlineMs?: number;
}

export interface GrantRevocationReport {
  revoked: number;
  cleared: number;
  unresolved: number;
}

function deadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('revoke deadline passed')), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

interface Marker {
  id: string;
  tenantId: string;
  providerAccountId: string | null;
  accountAddress: string | null;
}

/** Phase 1, under the lock: the token to revoke, or null when the marker is gone or the grant is in use. */
async function claim(
  deps: GrantRevocationDeps,
  marker: Marker
): Promise<{ token: string } | 'cleared' | null> {
  const now = deps.now();
  return deps.prisma.$transaction(
    async (tx: any) => {
      await lockGoogleGrant(tx, marker);
      const fresh = await tx.googleGrantRevocation.findFirst({ where: { id: marker.id } });
      if (!fresh) return null;
      const underway =
        fresh.status === 'REVOKING' &&
        fresh.startedAt &&
        fresh.startedAt.getTime() > now.getTime() - REVOKE_STALE_MS;
      if (underway) return null;
      const ref = {
        providerAccountId: fresh.providerAccountId,
        accountAddress: fresh.accountAddress,
      };
      if (await googleGrantInUse(tx, fresh.tenantId, ref)) {
        await tx.googleGrantRevocation.delete({ where: { id: fresh.id } });
        return 'cleared' as const;
      }
      await tx.googleGrantRevocation.update({
        where: { id: fresh.id },
        data: { status: 'REVOKING', startedAt: now },
      });
      return { token: fresh.refreshToken as string };
    },
    { timeout: 20_000 }
  );
}

export async function processGrantRevocations(
  deps: GrantRevocationDeps
): Promise<GrantRevocationReport> {
  const report: GrantRevocationReport = { revoked: 0, cleared: 0, unresolved: 0 };
  const staleBefore = new Date(deps.now().getTime() - REVOKE_STALE_MS);
  const markers: Marker[] = await deps.prisma.googleGrantRevocation.findMany({
    where: {
      OR: [{ status: 'PENDING' }, { status: 'REVOKING', startedAt: { lt: staleBefore } }],
      ...(deps.onlyTenantId ? { tenantId: deps.onlyTenantId } : {}),
    },
    orderBy: { requestedAt: 'asc' },
    take: BATCH,
    select: { id: true, tenantId: true, providerAccountId: true, accountAddress: true },
  });
  for (const marker of markers) {
    try {
      const claimed = await claim(deps, marker);
      if (claimed === 'cleared') report.cleared += 1;
      if (!claimed || claimed === 'cleared') continue;
      const client = deps.transports.oauth('GMAIL');
      const clear = () =>
        deps.prisma.googleGrantRevocation.deleteMany({
          where: { id: marker.id, status: 'REVOKING' },
        });
      const call = Promise.resolve().then(() => client?.revoke(claimed.token));
      try {
        await deadline(call, deps.revokeDeadlineMs ?? REVOKE_CALL_DEADLINE_MS);
      } catch {
        // The outcome is unknown: the marker stays REVOKING, which blocks every connect of the account
        // until the call ends (it clears the marker then) or the marker is stale.
        void call.then(clear, () => undefined).catch(() => undefined);
        report.unresolved += 1;
        continue;
      }
      await clear();
      report.revoked += 1;
    } catch (error) {
      console.warn('[grant-revocation] marker failed', errorCause(error));
    }
  }
  return report;
}

/** Production wiring: the shared encrypted client and the container's transports. */
export async function createGrantRevocationDeps(): Promise<GrantRevocationDeps> {
  const [{ prisma }, { container }] = await Promise.all([
    import('@intelliflow/db'),
    import('../../container.js'),
  ]);
  const adapters = container.adapters as unknown as { mailboxTransports: MailboxTransports };
  return { prisma, transports: adapters.mailboxTransports, now: () => new Date() };
}

/**
 * The job's part of the shared tick. It never throws, and does nothing (one cheap count) when no marker
 * waits. GOOGLE_CALENDAR_SYNC=off turns it off with the calendar.
 */
export async function runGrantRevocationTick(
  env: NodeJS.ProcessEnv,
  log: Pick<Console, 'warn' | 'info'> = console
): Promise<void> {
  if ((env.GOOGLE_CALENDAR_SYNC ?? '').trim().toLowerCase() === 'off') return;
  try {
    const { prisma } = await import('@intelliflow/db');
    const waiting = await prisma.googleGrantRevocation.count();
    if (waiting === 0) return;
    const report = await processGrantRevocations(await createGrantRevocationDeps());
    log.info('[grant-revocation] tick', report);
  } catch (error) {
    log.warn('[grant-revocation] tick failed', errorCause(error));
  }
}
