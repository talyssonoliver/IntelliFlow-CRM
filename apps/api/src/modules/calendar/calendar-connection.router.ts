/**
 * INT-02 (ADR-090): the user's own calendar connection. "Connect Google Calendar" has its own consent
 * (identity and calendar events only), its own state rows and its own credential, so it works for a
 * user of any mail provider and never reads or writes their mailbox. Mail and the calendar are
 * connected, reconnected and disconnected independently; the Google grant is revoked only when
 * nothing else in the tenant still holds a token for the account (calendar-connection-grant.ts).
 * The credential's token is always read with a top-level providerConnection query: the field
 * encryption extension decrypts top-level reads only, never a nested include. The owner-tenant address allowlist applies to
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
import { isDecryptFailure } from '../email/mailbox-undecryptable';
import {
  CREDENTIAL_PUBLIC_FIELDS,
  TOKEN_UNREADABLE,
  lockCalendarUser,
  assertGrantTokenLive,
  lockGoogleGrant,
  prepareGrantActivation,
  scheduleGoogleGrantRevocation,
} from './calendar-connection-grant';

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
    connection: {
      status: string;
      provider: string;
      accountAddress: string | null;
      grantedScopes: string[];
      lastErrorCode?: string | null;
    };
  } | null,
  googleAvailable: boolean
): CalendarConnectionOverviewDto {
  if (!row || row.status === 'DISCONNECTED') {
    return {
      connection: { state: 'NOT_CONNECTED', provider: null, accountAddress: null, syncedAt: null },
      googleAvailable,
    };
  }
  // A credential without the calendar permission is never synced (the claim needs the scope), so it
  // must ask for a reconnect rather than look ON.
  // A token that cannot be decrypted fails every round (the connection stays ACTIVE, so a fixed key
  // heals it): until a round reads it again the line asks for a reconnect, which replaces it.
  const needs =
    row.status === 'NEEDS_RECONNECT' ||
    row.connection.status !== 'ACTIVE' ||
    row.connection.lastErrorCode === TOKEN_UNREADABLE ||
    !hasGoogleCalendar(row.connection.grantedScopes ?? []);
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

/**
 * Best effort: gives a token back, unless anything else in the tenant still holds this account. Nothing
 * is excluded: a credential this call just retired is DISCONNECTED already, and one that was connected
 * again meanwhile (the same row, active once more) is exactly what must keep the grant.
 */
async function revokeUnlessInUse(
  ctx: Ctx,
  _transports: MailboxTransports,
  credential: {
    refreshToken: string | null;
    providerAccountId: string | null;
    accountAddress: string | null;
  }
): Promise<void> {
  // Never a call to Google from a request: a marker is recorded, and the background job gives the
  // grant back later if nothing holds it (google-grant-revocations.ts).
  await scheduleGoogleGrantRevocation(
    ctx.prismaWithTenant,
    ctx.tenant.tenantId,
    credential,
    credential.refreshToken
  );
}

interface OldCredential {
  id: string;
  refreshToken: string | null;
  providerAccountId: string | null;
  accountAddress: string | null;
}

/**
 * The credential as it was, for the revoke after a commit. When its token cannot be decrypted the rest
 * of the row is still read (without the token) and the token is null: there is nothing to give back,
 * and the replacement or removal goes ahead. Logged by id only, never the token.
 */
async function readCredentialForRevoke(
  tx: any,
  tenantId: string,
  id: string
): Promise<OldCredential | null> {
  try {
    return await tx.providerConnection.findFirst({ where: { id, tenantId } });
  } catch (error) {
    if (!isDecryptFailure(error)) throw error;
    console.warn('[calendar] stored token cannot be decrypted: its grant cannot be revoked', {
      credentialId: id,
    });
    const rest = await tx.providerConnection.findFirst({
      where: { id, tenantId },
      select: { id: true, providerAccountId: true, accountAddress: true },
    });
    return rest ? { ...rest, refreshToken: null } : null;
  }
}

const conflict = () =>
  new TRPCError({
    code: 'CONFLICT',
    message: 'This calendar was just changed. Reload and try again.',
  });

export const calendarConnectionRouter = createTRPCRouter({
  getMine: tenantProcedure.query(async ({ ctx }): Promise<CalendarConnectionOverviewDto> => {
    assertTenantContext(ctx);
    const c = ctx as unknown as Ctx;
    const row = await c.prismaWithTenant.calendarConnection.findFirst({
      where: mine(c),
      include: { connection: { select: CREDENTIAL_PUBLIC_FIELDS } },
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
      // by it, so without it nothing could sync). Never while a mailbox or another connection of the
      // tenant holds a token for the same account: Google's revoke would take their grant too.
      const refuse = async (error: TRPCError) => {
        await account.giveBack().catch(() => undefined);
        await scheduleGoogleGrantRevocation(
          c.prismaWithTenant,
          c.tenant.tenantId,
          { providerAccountId: account.oauthAccountId, accountAddress: account.address },
          account.refreshToken
        );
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
      let stored;
      try {
        stored = await storeConnection(c, {
          subject,
          address: account.address,
          refreshToken: account.refreshToken,
          scopes: account.scopes,
        });
      } catch (error) {
        // Not stored: the new grant is given back, unless something stored still holds this account
        // (a racing completion that won stores the same one).
        await revokeUnlessInUse(c, transports, {
          refreshToken: account.refreshToken,
          providerAccountId: subject,
          accountAddress: account.address,
        });
        throw error;
      }
      // The outcome is known: only now is the old account's grant given back, if it was replaced.
      if (stored.retired) await revokeUnlessInUse(c, transports, stored.retired);
      audit(c, stored.created ? 'CREATE' : 'UPDATE', stored.id, {
        provider: 'GOOGLE',
        refreshToken: 'set',
      });
      return toOverview(stored.overview, true);
    }),

  disconnect: verifiedTenantProcedure.mutation(async ({ ctx }): Promise<{ disconnected: true }> => {
    assertTenantContext(ctx);
    const c = ctx as unknown as Ctx;
    const transports = transportsOf(c);
    const row = await c.prismaWithTenant.calendarConnection.findFirst({
      where: mine(c),
      include: { connection: { select: CREDENTIAL_PUBLIC_FIELDS } },
    });
    if (!row || row.status === 'DISCONNECTED') {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'No calendar is connected.' });
    }
    // One transaction, under the user's lock, and only while the calendar row is still the one read
    // (its generation and its credential's token version): a connect, reconnect or switch made since
    // stands (CONFLICT). The credential is emptied without decrypting its token; the token is read
    // in here, when it can be, for the revoke after the commit. The row stays, marked DISCONNECTED, so
    // its event links survive a later reconnect and a mail connect does not recreate it.
    const ended = await c.prismaWithTenant.$transaction(async (tx: any) => {
      await lockCalendarUser(tx, row.tenantId, row.userId);
      const moved = await tx.calendarConnection.updateMany({
        where: {
          id: row.id,
          tenantId: row.tenantId,
          connectionId: row.connectionId,
          generation: row.generation,
          status: { not: 'DISCONNECTED' },
        },
        data: {
          status: 'DISCONNECTED',
          lockedUntil: null,
          nextSyncAt: null,
          generation: { increment: 1 },
        },
      });
      if (moved.count !== 1) throw conflict();
      const credential = await readCredentialForRevoke(tx, row.tenantId, row.connectionId);
      const retired = await tx.providerConnection.updateMany({
        where: {
          id: row.connectionId,
          tenantId: row.tenantId,
          tokenVersion: row.connection.tokenVersion,
        },
        data: {
          status: 'DISCONNECTED',
          lastErrorCode: null,
          refreshToken: null,
          tokenVersion: { increment: 1 },
        },
      });
      if (retired.count !== 1) throw conflict();
      return credential;
    });
    forgetAccessToken(row.connectionId, 'providerConnection');
    if (ended) {
      await revokeUnlessInUse(c, transports, ended);
    }
    audit(c, 'UPDATE', row.id, { disconnected: true });
    return { disconnected: true };
  }),
});

/**
 * Creates or reconnects the user's one calendar connection, in one transaction. The same Google account
 * reuses its credential; a different account moves the connection (and so its links) onto the new
 * credential, and the old one is retired (the sync starts that account over, keeping the old account's
 * links). `retired` is the old credential as it was (token in plain text) for the caller to give back
 * once the transaction has committed; nothing is revoked in here.
 */
async function storeConnection(
  c: Ctx,
  grant: { subject: string; address: string; refreshToken: string; scopes: string[] }
): Promise<{
  id: string;
  created: boolean;
  overview: any;
  retired: OldCredential | null;
}> {
  const db = c.prismaWithTenant;
  const { tenantId, userId } = c.tenant;
  const credentialData = {
    accountAddress: grant.address,
    refreshToken: grant.refreshToken,
    grantedScopes: grant.scopes,
    status: 'ACTIVE',
    lastErrorCode: null,
  };
  // Google is asked BEFORE the transaction (a network call never runs inside one, whose time limit a
  // slow refresh would eat): the token must still be accepted. A rate limit or outage is a retryable
  // error, and nothing is stored.
  await assertGrantTokenLive(transportsOf(c).oauth('GMAIL'), grant.refreshToken);
  const result = await db.$transaction(
    async (tx: any) => {
      // The user's connects and disconnects run one at a time, so what is read below is what is
      // replaced (two switches at once never leave a credential nothing points at). Then the account's
      // grant lock: a revoke of this account's grant cannot interleave with this activation.
      await lockCalendarUser(tx, tenantId, userId);
      await lockGoogleGrant(tx, {
        providerAccountId: grant.subject,
        accountAddress: grant.address,
      });
      // Under the lock: a revoke that is under way blocks this activation (retryable); a revoke that has
      // not started is cancelled, because this connect makes the grant in use again.
      await prepareGrantActivation(tx, {
        providerAccountId: grant.subject,
        accountAddress: grant.address,
      });
      const existing = await tx.calendarConnection.findFirst({ where: mine(c) });
      // The old token, plain text, for the revoke after the commit; null when it cannot be decrypted.
      const old = existing
        ? await readCredentialForRevoke(tx, tenantId, existing.connectionId)
        : null;
      // Only the id: the same-account row is replaced, never decrypted.
      const sameAccount = await tx.providerConnection.findFirst({
        where: { tenantId, userId, provider: 'GOOGLE', providerAccountId: grant.subject },
        select: { id: true },
      });
      const credential = sameAccount
        ? await tx.providerConnection.update({
            where: { id: sameAccount.id, tenantId },
            data: { ...credentialData, tokenVersion: { increment: 1 } },
          })
        : await tx.providerConnection.create({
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
      // Moves the ownership number on in this same transaction: a sync round that read the old number
      // writes nothing from here on. A new account starts without the old one's last-sync time.
      const fresh = {
        connectionId: credential.id,
        status: 'ACTIVE',
        failureCount: 0,
        nextSyncAt: null,
        lockedUntil: null,
      };
      let calendar;
      let retired: typeof old = null;
      if (existing) {
        calendar = await tx.calendarConnection.update({
          where: { id: existing.id, tenantId },
          data: {
            ...fresh,
            generation: { increment: 1 },
            ...(existing.connectionId !== credential.id ? { syncedAt: null } : {}),
          },
          include: { connection: { select: CREDENTIAL_PUBLIC_FIELDS } },
        });
        // The user moved to another Google account: the old credential is retired.
        if (existing.connectionId !== credential.id) {
          await tx.providerConnection.update({
            where: { id: existing.connectionId, tenantId },
            data: { status: 'DISCONNECTED', refreshToken: null, tokenVersion: { increment: 1 } },
          });
          retired = old;
        }
      } else {
        calendar = await tx.calendarConnection.create({
          data: { tenantId, userId, mode: 'TWO_WAY', externalCalendarId: 'primary', ...fresh },
          include: { connection: { select: CREDENTIAL_PUBLIC_FIELDS } },
        });
      }
      return {
        id: calendar.id,
        created: !existing,
        overview: calendar,
        retired,
        credentialId: credential.id,
        oldId: existing?.connectionId ?? null,
      };
    },
    { timeout: 15_000 }
  );
  forgetAccessToken(result.credentialId, 'providerConnection');
  if (result.oldId) forgetAccessToken(result.oldId, 'providerConnection');
  const { credentialId: _c, oldId: _o, ...stored } = result;
  return stored;
}
