/**
 * Google Calendar sync (MVP-013, INT-03). Each due calendar connection (a user's own Google calendar
 * connection with the calendar permission, due every four minutes so a change lands within five) is
 * claimed one at a time with a lease, read (google-calendar-pull.ts) then written to
 * (google-calendar-push.ts), and released with the outcome. The sync reads calendar_connections and
 * its provider_connections credential: it never looks at a mailbox, so any user can sync a calendar
 * whatever their mail provider. A failure backs the connection off and never touches mail. Google answering that the
 * calendar permission is gone marks it NEEDS_RECONNECT, and the sync stops until the user reconnects.
 * The shared background tick runs it (background-jobs.ts), unless GOOGLE_CALENDAR_SYNC=off.
 */
import { GoogleCalendarAdapter, MailboxTransportError } from '@intelliflow/adapters';
import {
  CalendarAuthenticationError,
  CalendarRateLimitError,
  type OAuthTokens,
} from '@intelliflow/application';
import {
  forgetAccessToken,
  getOAuthAccess,
  hasOAuthClient,
  oauthClientEnvNames,
  type MailboxTransports,
  type TransportMailbox,
} from '../email/mailbox-transport';
import { hasGoogleCalendar } from '../email/mail-sync-scopes';
import { CREDENTIAL_PUBLIC_FIELDS } from './calendar-connection-grant';
import { NO_SMTP_ACCOUNT, NO_SMTP_ENDPOINT } from '@intelliflow/validators';
import { errorCause, logNoClient } from '../email/mail-sync-report';
import {
  newReport,
  SyncOwnershipLost,
  type CalendarGateway,
  type CalendarSyncReport,
  type SyncContext,
} from './google-calendar-links';
import { pullChanges, type PullResult } from './google-calendar-pull';
import { pushChanges, type PushResult } from './google-calendar-push';
import { isDecryptFailure } from '../email/mailbox-undecryptable';

/**
 * A mailbox is due this long after its last round began. The shared tick runs every minute, so a round
 * starts between this and a minute later: four minutes keeps a change on either side within the five
 * the owner was promised (five would let it take up to six).
 */
export const CALENDAR_SYNC_INTERVAL_MS = 4 * 60_000;
const LEASE_MS = 5 * 60_000;
const CONNECTIONS_PER_TICK = 10;
/** A tick stops claiming mailboxes after this, so one tick always ends well inside a lease. */
const TICK_BUDGET_MS = 2 * 60_000;
/** Time one mailbox's round may take: well inside the lease. */
const CONNECTION_BUDGET_MS = 3 * 60_000;
const MAX_BACKOFF_MS = 6 * 60 * 60_000;
/** The scopes that let events be read and written (the connect asks for the first). */
const CALENDAR_SCOPE_URIS = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar',
];

export interface CalendarSyncDeps {
  prisma: any;
  transports: MailboxTransports;
  now: () => Date;
  /** The Google client for a round; defaults to the Google Calendar adapter. */
  gatewayFor?: (mailbox: { id: string }) => CalendarGateway;
  /** Tells the booker of a public booking cancelled from Google; none in tests that do not ask. */
  notifyCancelled?: SyncContext['notifyCancelled'];
}

/** The provider connection (the credential) as the encrypted client returns it. */
interface SyncCredential {
  id: string;
  tenantId: string;
  provider: string;
  status: string;
  refreshToken: string | null;
  tokenVersion: number;
  /** Google's immutable account id, captured at connect. */
  providerAccountId: string | null;
  grantedScopes: string[];
  lastErrorCode: string | null;
}

/** The calendar connection row, with its credential. */
interface SyncConnectionRow {
  id: string;
  tenantId: string;
  userId: string;
  connectionId: string;
  status: string;
  syncToken: string | null;
  failureCount: number;
  /** The ownership number (see google-calendar-links.ts `fenced`). */
  generation: number;
  connection: SyncCredential;
}

/** The credential in the shape the shared token helper reads (it is built for mailboxes). */
function asTransportMailbox(credential: SyncCredential): TransportMailbox {
  return {
    id: credential.id,
    tenantId: credential.tenantId,
    kind: 'GMAIL',
    refreshToken: credential.refreshToken,
    tokenVersion: credential.tokenVersion,
    ...NO_SMTP_ENDPOINT,
    ...NO_SMTP_ACCOUNT,
  } as unknown as TransportMailbox;
}

interface Claim {
  id: string;
  leaseUntil: Date;
  /**
   * The connection's ownership number as this claim made it: every claim, a takeover of an expired lease
   * included, moves it on in the same statement that takes the lease, so an earlier worker's writes and
   * calls (which carry the number they read) stop at once.
   */
  generation: number;
}

/** The code on a credential whose stored token could not be read: the status line must not say ON. */
export const TOKEN_UNREADABLE = 'TOKEN_UNREADABLE';

async function claimNext(deps: CalendarSyncDeps, now: Date): Promise<Claim | null> {
  const leaseUntil = new Date(now.getTime() + LEASE_MS);
  // The mailbox is picked once, in a materialised CTE, and only that row is updated. The shorter
  // `WHERE id IN (SELECT ... LIMIT 1 FOR UPDATE SKIP LOCKED)` form is run by Postgres as a join on
  // some plans, and then updates (locks) every due mailbox while the caller uses only the first:
  // the others would sit locked, unsynced, until their lease ran out.
  const rows: Array<{ id: string; lockedUntil: Date; generation: number }> = await deps.prisma
    .$queryRaw`
    WITH picked AS MATERIALIZED (
      SELECT cc.id FROM calendar_connections cc
      JOIN provider_connections pc ON pc."tenantId" = cc."tenantId" AND pc.id = cc."connectionId"
      WHERE cc.status = 'ACTIVE' AND cc.mode = 'TWO_WAY'
        AND pc.status = 'ACTIVE' AND pc.provider = 'GOOGLE'
        AND pc."grantedScopes" && ${CALENDAR_SCOPE_URIS}::text[]
        AND (cc."nextSyncAt" IS NULL OR cc."nextSyncAt" <= ${now})
        AND (cc."lockedUntil" IS NULL OR cc."lockedUntil" < ${now})
      ORDER BY cc."nextSyncAt" ASC NULLS FIRST
      LIMIT 1
      FOR UPDATE OF cc SKIP LOCKED
    )
    UPDATE calendar_connections c
    SET "lockedUntil" = ${leaseUntil}, generation = c.generation + 1
    FROM picked
    WHERE c.id = picked.id
    RETURNING c.id, c."lockedUntil", c.generation`;
  const row = rows[0];
  return row ? { id: row.id, leaseUntil: row.lockedUntil, generation: row.generation } : null;
}

/**
 * Writes the round's outcome only while this worker still holds the lease, the generation it claimed is
 * still the connection's and the credentials it read are still its: after a connect, reconnect or
 * disconnect nothing of the old round is written back.
 */
async function release(
  deps: CalendarSyncDeps,
  claim: Claim,
  credential: { id: string; tokenVersion: number },
  data: Record<string, unknown>
): Promise<boolean> {
  try {
    // The credential is checked in the same statement: after a reconnect nothing of the old round lands.
    await deps.prisma.calendarConnection.update({
      where: {
        id: claim.id,
        lockedUntil: claim.leaseUntil,
        generation: claim.generation,
        connection: { id: credential.id, tokenVersion: credential.tokenVersion },
      },
      data: { lockedUntil: null, ...data },
    });
    return true;
  } catch (error) {
    if ((error as { code?: unknown })?.code !== 'P2025') throw error; // another worker holds it now
    return false;
  }
}

function defaultGateway(): CalendarGateway {
  // The adapter's OAuth methods are not used: the access token comes from the mailbox's own grant.
  return new GoogleCalendarAdapter({
    oauthConfig: { clientId: '', clientSecret: '', redirectUri: '', scopes: [] },
    calendarId: 'primary',
  });
}

function tokensFor(access: string, scopes: string[], now: Date): OAuthTokens {
  return {
    accessToken: access,
    refreshToken: '',
    expiresAt: new Date(now.getTime() + 5 * 60_000),
    scope: scopes,
    tokenType: 'Bearer',
  };
}

/**
 * Which Google account a round runs for: Google's immutable id, never the address (an address can be
 * renamed, and the same account must keep its links). A mailbox without the id does not sync.
 */
export function accountKey(credential: { providerAccountId?: string | null }): string {
  return `sub:${credential.providerAccountId}`;
}

function roundContext(
  deps: CalendarSyncDeps,
  claim: Claim,
  row: SyncConnectionRow,
  accessToken: string,
  now: Date,
  report: CalendarSyncReport,
  deadline: number
): SyncContext {
  return {
    prisma: deps.prisma,
    generation: claim.generation,
    gateway: deps.gatewayFor ? deps.gatewayFor({ id: row.id }) : defaultGateway(),
    tokens: tokensFor(accessToken, row.connection.grantedScopes, now),
    connection: {
      id: row.id,
      tenantId: row.tenantId,
      userId: row.userId,
      account: accountKey(row.connection),
    },
    now,
    hasTime: () => deps.now().getTime() < deadline,
    report,
    failed: new Map(),
    notifyCancelled: deps.notifyCancelled,
  };
}

/**
 * The credential, read with a top-level query. #1627: a token that cannot be decrypted costs only this
 * connection its round, never the tick. The connection stays ACTIVE (a wrong key would otherwise
 * disconnect every customer, and a fixed key heals it), the failure goes through the ordinary failure
 * path (counted, backed off, logged), and the credential is flagged so the status line asks for a
 * reconnect instead of saying ON. A reconnect or a disconnect replaces the credential without decrypting it.
 */
async function readCredential(
  deps: CalendarSyncDeps,
  claim: Claim,
  row: SyncConnectionRow,
  report: CalendarSyncReport
): Promise<SyncCredential | null> {
  try {
    return await deps.prisma.providerConnection.findFirst({
      where: { id: row.connectionId, tenantId: row.tenantId },
    });
  } catch (error) {
    if (!isDecryptFailure(error)) throw error;
    console.error('[calendar-sync] connection token cannot be decrypted: round failed', {
      connectionId: row.id,
      cause: (error as Error).name,
    });
    report.failures += 1;
    // Only these credentials: a reconnect meanwhile moved tokenVersion on.
    await deps.prisma.providerConnection.updateMany({
      where: {
        id: row.connection.id,
        tenantId: row.tenantId,
        tokenVersion: row.connection.tokenVersion,
      },
      data: { lastErrorCode: TOKEN_UNREADABLE },
    });
    const failures = row.failureCount + 1;
    await release(deps, claim, row.connection, {
      failureCount: failures,
      nextSyncAt: new Date(deps.now().getTime() + backoffMs(failures)),
    });
    return null;
  }
}

/** The wait after the n-th failure in a row: doubling from the interval, capped. */
function backoffMs(failures: number): number {
  return Math.min(CALENDAR_SYNC_INTERVAL_MS * 2 ** failures, MAX_BACKOFF_MS);
}

/** The token reads again (the key was fixed): the unreadable flag no longer holds. */
async function clearUnreadableFlag(
  deps: CalendarSyncDeps,
  credential: SyncCredential
): Promise<void> {
  if (credential.lastErrorCode !== TOKEN_UNREADABLE) return;
  await deps.prisma.providerConnection.updateMany({
    where: {
      id: credential.id,
      tenantId: credential.tenantId,
      tokenVersion: credential.tokenVersion,
      lastErrorCode: TOKEN_UNREADABLE,
    },
    data: { lastErrorCode: null },
  });
}

async function syncConnection(
  deps: CalendarSyncDeps,
  claim: Claim,
  now: Date,
  report: CalendarSyncReport
): Promise<void> {
  const row: SyncConnectionRow | null = await deps.prisma.calendarConnection.findFirst({
    where: { id: claim.id },
    include: { connection: { select: CREDENTIAL_PUBLIC_FIELDS } },
  });
  // Changed hands between the claim and this read: the new owner starts its own round.
  if (!row || row.generation !== claim.generation) return;
  const nextRound = new Date(now.getTime() + CALENDAR_SYNC_INTERVAL_MS);
  // The token is read with a top-level query: the field encryption extension decrypts only those, so
  // the row's own `connection` include would hand Google the ciphertext.
  const credential = await readCredential(deps, claim, row, report);
  if (!credential) return;
  await clearUnreadableFlag(deps, credential);
  // The row can change between the claim and this read: check again what the claim looked for.
  if (
    row.status !== 'ACTIVE' ||
    credential.status !== 'ACTIVE' ||
    credential.provider !== 'GOOGLE' ||
    !hasGoogleCalendar(credential.grantedScopes)
  ) {
    await release(deps, claim, credential, { nextSyncAt: nextRound });
    return;
  }
  // Connected without Google's account id (its lookup failed, or it predates the id): the calendar stays
  // off and the reconnect card is shown, until a connect captures the id. Mail keeps working.
  if (!credential.providerAccountId) {
    report.reconnects += 1;
    await release(deps, claim, credential, { status: 'NEEDS_RECONNECT' });
    return;
  }
  // No Google client in this process (its env lacks it): a setup gap, not a connection failure.
  if (!hasOAuthClient(deps.transports, 'GMAIL')) {
    await release(deps, claim, credential, { nextSyncAt: nextRound });
    logNoClient(claim.id, 'GMAIL', oauthClientEnvNames('GMAIL'));
    return;
  }

  // What the pull finished stays, even when the push then fails.
  const progress: Record<string, unknown> = {};
  let version = credential.tokenVersion;
  const transportRow = asTransportMailbox(credential);
  try {
    let access = await getOAuthAccess(
      deps.prisma,
      transportRow,
      deps.transports,
      now,
      'providerConnection'
    );
    version = access.tokenVersion;
    const deadline = deps.now().getTime() + CONNECTION_BUDGET_MS;
    // Google's changes first, then Aurora's: what the pull finished stays even if the push fails.
    // Where a retry in this run resumes: the latest saved state, not the one the run began with.
    let saved = row.syncToken;
    const round = async (accessToken: string) => {
      const ctx = roundContext(deps, claim, row, accessToken, now, report, deadline);
      ctx.rememberState = (state) => {
        saved = state;
      };
      const pulled = await pullChanges(ctx, saved);
      saved = pulled.syncToken;
      progress.syncToken = pulled.syncToken;
      return { pulled, pushed: await pushChanges(ctx, { patch: pulled.complete }) };
    };
    let done: { pulled: PullResult; pushed: PushResult };
    try {
      done = await round(access.accessToken);
    } catch (error) {
      if (!(error instanceof CalendarAuthenticationError)) throw error;
      // The access token may just have run out during the round: drop it and go again with a fresh
      // one, once (both directions are idempotent). Refused again, the permission is gone.
      forgetAccessToken(credential.id, 'providerConnection');
      access = await getOAuthAccess(
        deps.prisma,
        transportRow,
        deps.transports,
        now,
        'providerConnection'
      );
      version = access.tokenVersion;
      done = await round(access.accessToken);
    }
    const { pulled, pushed } = done;
    const released = await release(
      deps,
      claim,
      { id: credential.id, tokenVersion: version },
      {
        syncToken: pulled.syncToken,
        syncedAt: now,
        failureCount: 0,
        // More to do: due again on the next tick (after Google's wait, if it asked for one); caught up:
        // wait the interval.
        nextSyncAt:
          pulled.complete && pushed.complete
            ? nextRound
            : new Date(deps.now().getTime() + (pulled.retryAfterMs ?? 0)),
      }
    );
    // A round whose claim was taken over meanwhile wrote nothing: it is not counted as synced.
    if (released) report.mailboxesSynced += 1;
  } catch (error) {
    await endRound(
      deps,
      claim,
      row,
      { id: credential.id, tokenVersion: version },
      progress,
      report,
      error
    );
  }
}

/** What a failed round does: nothing if the connection changed hands, else reconnect or back off. */
async function endRound(
  deps: CalendarSyncDeps,
  claim: Claim,
  row: SyncConnectionRow,
  current: { id: string; tokenVersion: number },
  progress: Record<string, unknown>,
  report: CalendarSyncReport,
  error: unknown
): Promise<void> {
  // The connection changed hands during the round: nothing more is written, and it is not a failure.
  if (error instanceof SyncOwnershipLost) return;
  // Google says the permission is not there (never granted or withdrawn): stop until reconnected.
  if (error instanceof CalendarAuthenticationError) {
    report.reconnects += 1;
    await release(deps, claim, current, { ...progress, status: 'NEEDS_RECONNECT' });
    return;
  }
  report.failures += 1;
  const failures = row.failureCount + 1;
  // Google's own wait, when it gave one, is a minimum on top of the (capped) backoff.
  const asked = error instanceof CalendarRateLimitError ? error.retryAfterSeconds * 1000 : 0;
  await release(deps, claim, current, {
    ...progress,
    failureCount: failures,
    nextSyncAt: new Date(deps.now().getTime() + Math.max(backoffMs(failures), asked)),
  });
  logFailure(claim.id, error);
}

/** Class name and codes only: never an event title, an address or a token. */
function logFailure(
  connectionId: string,
  error: unknown,
  log: Pick<Console, 'warn'> = console
): void {
  const code = error instanceof MailboxTransportError ? error.code : undefined;
  log.warn('[calendar-sync] round failed', { connectionId, ...errorCause(error), code });
}

/** One tick: sync the due mailboxes, one claim at a time, within the tick budget. */
export async function runCalendarSync(deps: CalendarSyncDeps): Promise<CalendarSyncReport> {
  const report = newReport();
  const startedAt = deps.now().getTime();
  for (let i = 0; i < CONNECTIONS_PER_TICK; i++) {
    const claimedAt = deps.now();
    if (claimedAt.getTime() - startedAt >= TICK_BUDGET_MS) break;
    const claim = await claimNext(deps, claimedAt);
    if (!claim) break;
    await syncConnection(deps, claim, claimedAt, report);
  }
  return report;
}

/** GOOGLE_CALENDAR_SYNC=off turns the calendar sync off in this process (the inbox sync keeps running). */
export function calendarSyncEnabled(env: NodeJS.ProcessEnv): boolean {
  return (env.GOOGLE_CALENDAR_SYNC ?? '').trim().toLowerCase() !== 'off';
}

/**
 * Production wiring: the shared encrypted Prisma client, the container's transports, and the booking
 * cancellation notice with the container's email sender.
 */
export async function createCalendarSyncDeps(): Promise<CalendarSyncDeps> {
  const [{ prisma }, { container, getApiPrisma }, { notifyBookerOfCancellation }] =
    await Promise.all([
      import('@intelliflow/db'),
      import('../../container.js'),
      import('./booking-cancellation.js'),
    ]);
  const adapters = container.adapters as unknown as {
    mailboxTransports: MailboxTransports;
    notificationService?: Parameters<typeof notifyBookerOfCancellation>[2];
  };
  return {
    prisma,
    transports: adapters.mailboxTransports,
    now: () => new Date(),
    notifyCancelled: (appointment) =>
      notifyBookerOfCancellation(getApiPrisma(), appointment, adapters.notificationService),
  };
}

/**
 * The calendar sync's part of the shared tick. It never throws, so it can follow the inbox sync in a
 * `finally`: a failure here is logged and the next tick tries again. Mailboxes are due every four
 * minutes whatever the tick's interval, so a faster tick does not sync more often.
 */
export async function runCalendarSyncTick(
  env: NodeJS.ProcessEnv,
  log: Pick<Console, 'warn' | 'info'> = console
): Promise<void> {
  if (!calendarSyncEnabled(env)) return;
  try {
    const report = await runCalendarSync(await createCalendarSyncDeps());
    if (report.mailboxesSynced + report.failures + report.reconnects > 0) {
      log.info('[calendar-sync] tick', report);
    }
  } catch (error) {
    log.warn('[calendar-sync] tick failed', errorCause(error));
  }
}
