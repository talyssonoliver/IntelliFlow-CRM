/**
 * INT-02 (ADR-090): the user's own calendar connection. "Connect Google Calendar" has its own consent
 * (identity and calendar events only), its own state rows and its own credential, so it works for a
 * user of any mail provider and never reads or writes their mailbox. Mail and the calendar are
 * connected, reconnected and disconnected independently; the Google grant is revoked only when
 * neither still uses it (calendar-connection-grant.ts). The owner-tenant address allowlist applies to
 * the connected Google account, as it does for a mailbox. tenantId and userId come from the context.
 */
import { createHash, randomBytes } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { MailboxTransportError, createPkcePair } from '@intelliflow/adapters';
import { EMAIL_LIMITS } from '@intelliflow/domain';
import {
  CALENDAR_STATE_PREFIX,
  calendarOauthCompleteInputSchema,
  calendarOauthStartInputSchema,
  type CalendarConnectionOverviewDto,
} from '@intelliflow/validators';
import { createTRPCRouter, tenantProcedure, verifiedTenantProcedure } from '../../trpc';
import { assertTenantContext } from '../../security/tenant-context';
import { getAuditLogger } from '../../security/audit-logger';
import { assertMailboxAllowed } from '../email/mailbox-connect-policy';
import { requireEncryptionKey } from '../email/encryption-guard';
import { connectAccount, connectStartUrl } from '../email/oauth-connect';
import { forgetAccessToken, type MailboxTransports } from '../email/mailbox-transport';
import { hasGoogleCalendar } from '../email/mail-sync-scopes';
import { mailUsesGoogleAccount } from './calendar-connection-grant';

interface Ctx {
  prisma: any;
  prismaWithTenant: any;
  tenant: { tenantId: string; userId: string };
  adapters?: Record<string, unknown>;
}

const hash = (state: string) => createHash('sha256').update(state).digest('hex');

function transportsOf(ctx: Ctx): MailboxTransports {
  const transports = ctx.adapters?.mailboxTransports as MailboxTransports | undefined;
  if (!transports) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Calendar connections are not available on this server.',
    });
  }
  return transports;
}

/** Ids only: never an address or a token. */
function audit(
  ctx: Ctx,
  action: 'CREATE' | 'UPDATE',
  id: string,
  details: Record<string, unknown>
) {
  getAuditLogger(ctx.prisma)
    .logAction(action, 'calendar_connection', id, ctx.tenant.tenantId, {
      actorId: ctx.tenant.userId,
      afterState: details,
    })
    .catch((err: unknown) => console.error('[calendar] Audit log failed:', err));
}

const mine = (ctx: Ctx) => ({
  tenantId: ctx.tenant.tenantId,
  userId: ctx.tenant.userId,
  mode: 'TWO_WAY',
});

export function toOverview(
  row: {
    status: string;
    syncedAt: Date | null;
    connection: { status: string; provider: string; accountAddress: string | null };
  } | null,
  googleAvailable: boolean
): CalendarConnectionOverviewDto {
  if (!row || row.status === 'DISCONNECTED') {
    return {
      connection: { state: 'NOT_CONNECTED', provider: null, accountAddress: null, syncedAt: null },
      googleAvailable,
    };
  }
  const needs = row.status === 'NEEDS_RECONNECT' || row.connection.status !== 'ACTIVE';
  return {
    connection: {
      state: needs ? 'NEEDS_RECONNECT' : 'ON',
      provider: 'GOOGLE',
      accountAddress: row.connection.accountAddress,
      syncedAt: row.syncedAt ? row.syncedAt.toISOString() : null,
    },
    googleAvailable,
  };
}

/** Best effort: gives the old grant back, unless mail still uses the same Google account. */
async function revokeUnlessMail(
  ctx: Ctx,
  transports: MailboxTransports,
  credential: { refreshToken: string | null; providerAccountId: string | null }
): Promise<void> {
  if (!credential.refreshToken) return;
  if (
    credential.providerAccountId &&
    (await mailUsesGoogleAccount(
      ctx.prismaWithTenant,
      ctx.tenant.tenantId,
      ctx.tenant.userId,
      credential.providerAccountId
    ))
  ) {
    return;
  }
  await transports
    .oauth('GMAIL')
    ?.revoke(credential.refreshToken)
    .catch(() => undefined);
}

export const calendarConnectionRouter = createTRPCRouter({
  getMine: tenantProcedure.query(async ({ ctx }): Promise<CalendarConnectionOverviewDto> => {
    assertTenantContext(ctx);
    const c = ctx as unknown as Ctx;
    const row = await c.prismaWithTenant.calendarConnection.findFirst({
      where: mine(c),
      include: { connection: true },
    });
    const transports = c.adapters?.mailboxTransports as MailboxTransports | undefined;
    return toOverview(row, Boolean(transports?.oauthConfigured?.GMAIL));
  }),

  oauthStart: verifiedTenantProcedure
    .input(calendarOauthStartInputSchema)
    .mutation(async ({ ctx }): Promise<{ url: string }> => {
      assertTenantContext(ctx);
      const c = ctx as unknown as Ctx;
      const transports = transportsOf(c);
      if (!transports.oauthConfigured.GMAIL) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Signing in with Google is not configured on this server.',
        });
      }
      requireEncryptionKey();
      // The prefix tells the shared callback page this is the calendar flow.
      const state = CALENDAR_STATE_PREFIX + randomBytes(32).toString('base64url');
      const { verifier, challenge } = createPkcePair();
      await c.prismaWithTenant.calendarOAuthState.create({
        data: {
          tenantId: c.tenant.tenantId,
          userId: c.tenant.userId,
          provider: 'GOOGLE',
          stateHash: hash(state),
          codeVerifier: verifier,
          expiresAt: new Date(Date.now() + EMAIL_LIMITS.oauthStateTtlMinutes * 60_000),
        },
      });
      const url = connectStartUrl(transports, 'GMAIL', {
        state,
        codeChallenge: challenge,
        calendarOnly: true,
      });
      if (!url) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Not configured.' });
      return { url };
    }),

  oauthComplete: verifiedTenantProcedure
    .input(calendarOauthCompleteInputSchema)
    .mutation(async ({ ctx, input }): Promise<CalendarConnectionOverviewDto> => {
      assertTenantContext(ctx);
      const c = ctx as unknown as Ctx;
      const invalid = () =>
        new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This connection link has expired. Start again.',
        });
      const owner = { tenantId: c.tenant.tenantId, userId: c.tenant.userId, provider: 'GOOGLE' };
      // Read through Prisma (decrypts the verifier), then consume it exactly once.
      const saved: { id: string; codeVerifier: string; expiresAt: Date } | null =
        await c.prismaWithTenant.calendarOAuthState.findFirst({
          where: { stateHash: hash(input.state), ...owner },
        });
      if (!saved) throw invalid();
      const consumed = await c.prismaWithTenant.calendarOAuthState.deleteMany({
        where: { id: saved.id, ...owner },
      });
      if (consumed.count !== 1 || saved.expiresAt.getTime() <= Date.now()) throw invalid();

      const transports = transportsOf(c);
      if (!transports.oauthConfigured.GMAIL) throw invalid();
      let account;
      try {
        account = await connectAccount(
          transports,
          'GMAIL',
          { code: input.code, verifier: saved.codeVerifier, accountsServer: null },
          new Date()
        );
      } catch (error) {
        const code = error instanceof MailboxTransportError ? error.code : 'AUTH_FAILED';
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `${code}: The calendar could not be connected.`,
        });
      }

      // The grant is given back whenever it is not stored: the allowlist refused the account, the user
      // unticked the calendar permission, or Google's account id could not be read (the sync is keyed
      // by it, so without it nothing could sync).
      const refuse = async (error: TRPCError) => {
        await account.giveBack().catch(() => undefined);
        throw error;
      };
      try {
        assertMailboxAllowed(c.tenant.tenantId, account.address);
      } catch (refusal) {
        return refuse(refusal as TRPCError);
      }
      if (!hasGoogleCalendar(account.scopes)) {
        return refuse(
          new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'MISSING_PERMISSIONS: Allow Aurora to use your calendar when Google asks, then connect again.',
          })
        );
      }
      const subject = account.oauthAccountId;
      if (!subject) {
        return refuse(
          new TRPCError({
            code: 'BAD_REQUEST',
            message: 'AUTH_FAILED: Google did not identify the account. Try connecting again.',
          })
        );
      }

      requireEncryptionKey();
      try {
        const row = await storeConnection(c, transports, {
          subject,
          address: account.address,
          refreshToken: account.refreshToken,
          scopes: account.scopes,
        });
        audit(c, row.created ? 'CREATE' : 'UPDATE', row.id, {
          provider: 'GOOGLE',
          refreshToken: 'set',
        });
        return toOverview(row.overview, true);
      } catch (error) {
        // Not stored: the new grant is given back, unless mail uses the same Google account.
        await revokeUnlessMail(c, transports, {
          refreshToken: account.refreshToken,
          providerAccountId: subject,
        });
        throw error;
      }
    }),

  disconnect: verifiedTenantProcedure.mutation(async ({ ctx }): Promise<{ disconnected: true }> => {
    assertTenantContext(ctx);
    const c = ctx as unknown as Ctx;
    const transports = transportsOf(c);
    const row = await c.prismaWithTenant.calendarConnection.findFirst({
      where: mine(c),
      include: { connection: true },
    });
    if (!row || row.status === 'DISCONNECTED') {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'No calendar is connected.' });
    }
    const credential = row.connection;
    // Cleared first, and only if these are still the credentials read: a reconnect made meanwhile
    // stands (CONFLICT), and only the grant actually disconnected is revoked. The row stays, marked
    // DISCONNECTED, so its event links survive a later reconnect and a mail connect does not recreate it.
    await c.prismaWithTenant.providerConnection
      .update({
        where: {
          id: credential.id,
          tenantId: credential.tenantId,
          tokenVersion: credential.tokenVersion,
        },
        data: {
          status: 'DISCONNECTED',
          lastErrorCode: null,
          refreshToken: null,
          tokenVersion: { increment: 1 },
        },
      })
      .catch((err: unknown) => {
        if ((err as { code?: unknown })?.code === 'P2025') {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'This calendar was just changed. Reload and try again.',
          });
        }
        throw err;
      });
    await c.prismaWithTenant.calendarConnection.update({
      where: { id: row.id, tenantId: row.tenantId },
      data: { status: 'DISCONNECTED', lockedUntil: null, nextSyncAt: null },
    });
    forgetAccessToken(credential.id, 'providerConnection');
    await revokeUnlessMail(c, transports, credential);
    audit(c, 'UPDATE', row.id, { disconnected: true });
    return { disconnected: true };
  }),
});

/**
 * Creates or reconnects the user's one calendar connection. The same Google account reuses its
 * credential; a different account moves the connection (and so its links) onto the new credential,
 * and the old one is retired (the sync starts that account over, keeping the old account's links).
 */
async function storeConnection(
  c: Ctx,
  transports: MailboxTransports,
  grant: { subject: string; address: string; refreshToken: string; scopes: string[] }
): Promise<{ id: string; created: boolean; overview: any }> {
  const db = c.prismaWithTenant;
  const { tenantId, userId } = c.tenant;
  const existing = await db.calendarConnection.findFirst({
    where: mine(c),
    include: { connection: true },
  });
  const credentialData = {
    accountAddress: grant.address,
    refreshToken: grant.refreshToken,
    grantedScopes: grant.scopes,
    status: 'ACTIVE',
    lastErrorCode: null,
  };
  const sameAccount = await db.providerConnection.findFirst({
    where: { tenantId, userId, provider: 'GOOGLE', providerAccountId: grant.subject },
  });
  const credential = sameAccount
    ? await db.providerConnection.update({
        where: { id: sameAccount.id, tenantId },
        data: { ...credentialData, tokenVersion: { increment: 1 } },
      })
    : await db.providerConnection.create({
        data: {
          tenantId,
          userId,
          scope: 'USER',
          provider: 'GOOGLE',
          authType: 'OAUTH2',
          providerAccountId: grant.subject,
          ...credentialData,
        },
      });
  forgetAccessToken(credential.id, 'providerConnection');

  const fresh = {
    connectionId: credential.id,
    status: 'ACTIVE',
    failureCount: 0,
    nextSyncAt: null,
    lockedUntil: null,
  };
  let calendar;
  if (existing) {
    calendar = await db.calendarConnection.update({
      where: { id: existing.id, tenantId },
      data: fresh,
      include: { connection: true },
    });
    // The user moved to another Google account: the old credential is retired, its grant returned.
    if (existing.connectionId !== credential.id) {
      await db.providerConnection.update({
        where: { id: existing.connectionId, tenantId },
        data: { status: 'DISCONNECTED', refreshToken: null, tokenVersion: { increment: 1 } },
      });
      forgetAccessToken(existing.connectionId, 'providerConnection');
      await revokeUnlessMail(c, transports, existing.connection);
    }
  } else {
    calendar = await db.calendarConnection.create({
      data: { tenantId, userId, mode: 'TWO_WAY', externalCalendarId: 'primary', ...fresh },
      include: { connection: true },
    });
  }
  return { id: calendar.id, created: !existing, overview: calendar };
}
