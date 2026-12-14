/**
 * Email Mailbox Router — PG-207 (owner rulings Q1, Q6, Q7; ADR-085).
 *
 * A user connects their own mailbox (SMTP with Gmail/Outlook presets, or
 * Google / Microsoft / Zoho OAuth); an admin connects the company mailbox. The owner
 * of a USER mailbox always comes from ctx, never from input.
 *
 * Secrets: written only as plain strings through the field-encryption client
 * after `requireEncryptionKey()`; never returned (DTO booleans), never logged
 * or audited (audit records "set"/"cleared"). OAuth: PKCE S256, an opaque
 * state stored only as its sha256 with the encrypted verifier, consumed once
 * by the same user/tenant/provider within 10 minutes, completed through this
 * authenticated call from the web callback page; the From address is the
 * provider-verified account address. Disconnect revokes (best effort) and
 * deletes every secret.
 */
import { createHash, randomBytes } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { MailboxTransportError, createPkcePair } from '@intelliflow/adapters';
import { EMAIL_LIMITS, type MailboxErrorCode } from '@intelliflow/domain';
import {
  NO_SMTP_ACCOUNT,
  NO_SMTP_ENDPOINT,
  mailboxScopeInputSchema,
  oauthCompleteInputSchema,
  oauthStartInputSchema,
  pickSmtpEndpoint,
  saveSmtpMailboxInputSchema,
  smtpAccountConfig,
  smtpAccountDiffers,
  smtpAccountFields,
  smtpEndpointConfig,
  smtpEndpointDiffers,
  type ConnectionTestResultDto,
  type MailboxDto,
  type MyMailboxDto,
  type SaveSmtpMailboxInput,
  type SendingIdentityDto,
} from '@intelliflow/validators';
import { createTRPCRouter, tenantProcedure, verifiedTenantProcedure } from '../../trpc';
import { assertTenantContext } from '../../security/tenant-context';
import { resolveSender } from './mailbox-sender';
import {
  assertIdentitiesAllowed,
  assertMailboxAllowed,
  assertPersonalConfirmed,
  type MailboxIdentity,
} from './mailbox-connect-policy';
import {
  assertEmailAdmin,
  auditEmail,
  emailRuntimeDeps,
  prismaErrorCode,
  type EmailRouterCtx,
  type EmailAuditResource,
} from './email-access';
import { toMailboxDto, type MailboxRowLike } from './email-dto';
import { requireEncryptionKey } from './encryption-guard';
import { errorCause } from './mail-sync-report';
import { hasGoogleCalendar } from './mail-sync-scopes';
import {
  lockCalendarUser,
  assertGrantTokenLive,
  lockGoogleGrant,
  hasPendingRevocation,
  prepareGrantActivation,
  scheduleGoogleGrantRevocation,
} from '../calendar/calendar-connection-grant';
import { smtpFailure } from './smtp-check';
import { type TransportMailbox } from './mailbox-transport';
import { freshScanState, freshSyncState } from './mailbox-fresh-state';
import {
  CONNECT_STATE_PREFIX,
  READ_CHECK_STATE_PREFIX,
  checkOAuthMailbox,
  connectAccount,
  connectStartUrl,
  isMarkedGmailState,
  googleClientId,
  hasRequiredScopes,
  isCheckedAccount,
  readCheckBinding,
  revokeGrant,
} from './oauth-connect';

const RESOURCE: EmailAuditResource = 'email_mailbox';

type MailboxScope = 'USER' | 'TENANT';
type MailboxRow = MailboxRowLike & TransportMailbox & { scope: string; userId: string | null };

// ─── Connection-test limiter (5 per minute per user, per process) ───────────
const TEST_LIMIT = 5;
const TEST_WINDOW_MS = 60_000;
const testCalls = new Map<string, number[]>();

/** Test-only: forget recorded connection tests. */
export function __resetConnectionTestLimiter(): void {
  testCalls.clear();
}

function consumeConnectionTest(userId: string, now: number): void {
  const recent = (testCalls.get(userId) ?? []).filter((at) => now - at < TEST_WINDOW_MS);
  if (recent.length >= TEST_LIMIT) {
    throw new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many connection tests. Wait a minute and try again.',
    });
  }
  recent.push(now);
  testCalls.set(userId, recent);
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function ownerFor(ctx: EmailRouterCtx, scope: MailboxScope) {
  return scope === 'TENANT'
    ? { tenantId: ctx.tenant.tenantId, scope, userId: null as string | null }
    : { tenantId: ctx.tenant.tenantId, scope, userId: ctx.tenant.userId as string | null };
}

function assertScopeAllowed(ctx: EmailRouterCtx, scope: MailboxScope, action: string): void {
  if (scope === 'TENANT') assertEmailAdmin(ctx, RESOURCE, action);
}

async function findMailbox(ctx: EmailRouterCtx, scope: MailboxScope): Promise<MailboxRow | null> {
  const owner = ownerFor(ctx, scope);
  return ctx.prismaWithTenant.emailMailbox.findFirst({
    where:
      scope === 'TENANT'
        ? { tenantId: owner.tenantId, scope: 'TENANT' }
        : { tenantId: owner.tenantId, scope: 'USER', userId: owner.userId },
  });
}

function mailboxNotFound(): TRPCError {
  return new TRPCError({ code: 'NOT_FOUND', message: 'No mailbox is connected.' });
}

/**
 * INT-02: records the calendar connection from a Gmail connect that granted the calendar permission,
 * when the user has no calendar connection at all (not even a disconnected one).
 */
async function adoptCalendarGrant(
  ctx: EmailRouterCtx,
  grant: { subject: string; address: string; refreshToken: string; scopes: string[] },
  written: { id: string; tokenVersion: number }
): Promise<void> {
  if (!hasGoogleCalendar(grant.scopes)) return;
  const db = ctx.prismaWithTenant;
  const { tenantId, userId } = ctx.tenant;
  const has = await db.calendarConnection.count({ where: { tenantId, userId, mode: 'TWO_WAY' } });
  if (has > 0) return;
  await db.$transaction(async (tx: any) => {
    // Same locks, same order, as the calendar connect: the user's connects one at a time, then the
    // account's grant. What was counted above is counted again under the lock.
    await lockCalendarUser(tx, tenantId, userId);
    await lockGoogleGrant(tx, {
      providerAccountId: grant.subject,
      accountAddress: grant.address,
    });
    const again = await tx.calendarConnection.count({
      where: { tenantId, userId, mode: 'TWO_WAY' },
    });
    if (again > 0) return;
    // The mailbox just written must still be the one holding this token: a disconnect (or a reconnect)
    // in the gap before this transaction means the grant is gone or someone else's, so it is not adopted.
    const mailbox = await tx.emailMailbox.findFirst({
      where: { id: written.id, tenantId, status: 'ACTIVE', tokenVersion: written.tokenVersion },
      select: { id: true },
    });
    if (!mailbox) return;
    // A grant waiting to be given back is never adopted.
    if (
      await hasPendingRevocation(tx, {
        providerAccountId: grant.subject,
        accountAddress: grant.address,
      })
    )
      return;
    const credential = await tx.providerConnection.create({
      data: {
        tenantId,
        userId,
        scope: 'USER',
        provider: 'GOOGLE',
        authType: 'OAUTH2',
        providerAccountId: grant.subject,
        accountAddress: grant.address,
        refreshToken: grant.refreshToken,
        grantedScopes: grant.scopes,
      },
    });
    await tx.calendarConnection.create({
      data: { tenantId, userId, connectionId: credential.id, mode: 'TWO_WAY' },
    });
  });
}

/** A just-minted token that was not stored: a Gmail one is queued to be given back (when nothing holds the account). */
async function giveBackUnlessInUse(
  ctx: EmailRouterCtx,
  provider: string,
  account: {
    address: string;
    oauthAccountId: string | null;
    refreshToken: string;
    giveBack: () => Promise<void>;
  }
): Promise<void> {
  if (provider !== 'GMAIL') {
    await account.giveBack().catch(() => undefined);
    return;
  }
  // Never a call to Google from a request: a marker is recorded, and the background job gives the grant
  // back later if nothing holds it.
  await scheduleGoogleGrantRevocation(
    ctx.prismaWithTenant,
    ctx.tenant.tenantId,
    { providerAccountId: account.oauthAccountId, accountAddress: account.address },
    account.refreshToken
  );
}

function stateHash(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

/**
 * Creates or updates the scope's mailbox. A racing duplicate is CONFLICT, and
 * so is an update whose row changed since it was read and validated: a kept
 * password is only ever paired with the server it was checked against.
 */
async function writeMailbox(
  ctx: EmailRouterCtx,
  existing: MailboxRow | null,
  owner: ReturnType<typeof ownerFor>,
  written: Record<string, unknown>
): Promise<MailboxRow> {
  const data = written.status === 'ACTIVE' ? { ...written, ...freshScanState() } : written;
  // The allowlist is enforced here too, the one place every connection is written.
  if (written.status !== 'DISCONNECTED') {
    assertIdentitiesAllowed(owner.tenantId, written as MailboxIdentity);
  }
  try {
    // A Google mailbox activates a grant: it is stored under the account's grant lock, the one every
    // revoke takes, so a revoke's check and its revoke never straddle this write. The lock is taken
    // with whatever identifies the account (its id when Google gave one, always its address), so a
    // connect without an id is serialised with a revoke too. Under it, Google must still accept the
    // token: one revoked while this connect waited is never stored as active.
    const google =
      data.kind === 'GMAIL' && data.status === 'ACTIVE' && typeof data.refreshToken === 'string'
        ? data
        : null;
    if (google) {
      // Google is asked BEFORE the transaction (no network call inside one, whose time limit a slow
      // refresh would eat); a rate limit or outage is a retryable error and nothing is stored.
      await assertGrantTokenLive(
        emailRuntimeDeps(ctx).transports.oauth('GMAIL'),
        google.refreshToken as string
      );
      const account = {
        providerAccountId: google.oauthAccountId as string | null,
        accountAddress: google.accountAddress as string | null,
      };
      return await ctx.prismaWithTenant.$transaction(
        async (tx: any) => {
          await lockGoogleGrant(tx, account);
          // A revoke that is under way blocks this activation (retryable); one that has not started is
          // cancelled, because this connect makes the grant in use again.
          await prepareGrantActivation(tx, account);
          return persistMailbox(tx, existing, owner, data);
        },
        { timeout: 15_000 }
      );
    }
    return await persistMailbox(ctx.prismaWithTenant, existing, owner, data);
  } catch (err) {
    if (prismaErrorCode(err) === 'P2002') {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'This mailbox was just connected. Reload and try again.',
      });
    }
    if (prismaErrorCode(err) === 'P2025') {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'This mailbox was just changed. Reload and try again.',
      });
    }
    throw err;
  }
}

/** The row's write: an update pinned to the credentials read, or a create. */
async function persistMailbox(
  db: any,
  existing: MailboxRow | null,
  owner: ReturnType<typeof ownerFor>,
  data: Record<string, unknown>
): Promise<MailboxRow> {
  if (existing) {
    // New credentials: cached access tokens of the old ones stop being valid,
    // and an in-flight bounce scan loses its lease (its writes are refused).
    return await db.emailMailbox.update({
      where: {
        id: existing.id,
        tenantId: existing.tenantId,
        tokenVersion: existing.tokenVersion,
      },
      data: {
        ...data,
        ...freshSyncState(),
        tokenVersion: { increment: 1 },
        lockedUntil: null,
      },
    });
  }
  return await db.emailMailbox.create({
    data: { tenantId: owner.tenantId, scope: owner.scope, userId: owner.userId, ...data },
  });
}

function secretAudit(value: string | null | undefined): 'set' | 'cleared' | 'unchanged' {
  if (value === undefined) return 'unchanged';
  return value === null ? 'cleared' : 'set';
}

function badRequest(message: string): TRPCError {
  return new TRPCError({ code: 'BAD_REQUEST', message });
}

/**
 * A stored password is only reused for the same server and account: it must
 * never be sent to a host or username it was not entered for.
 */
function assertStoredPasswordsReusable(input: SaveSmtpMailboxInput, existing: MailboxRow): void {
  const smtpAccountChanged =
    smtpEndpointDiffers(existing, input) || smtpAccountDiffers(existing, input);
  if (input.smtpPassword === undefined && smtpAccountChanged) {
    throw badRequest('Re-enter the password when you change the server or username.');
  }
  const imapAccountChanged =
    existing.imapHost !== input.imapHost || existing.imapUsername !== input.imapUsername;
  if (
    input.imapHost &&
    input.imapPassword === undefined &&
    existing.imapPassword &&
    imapAccountChanged
  ) {
    throw badRequest('Re-enter the IMAP password when you change the IMAP server or username.');
  }
}

/** Every password the mailbox needs is either sent now or safely reusable; secrets need the key. */
function assertPasswordsAvailable(input: SaveSmtpMailboxInput, stored: MailboxRow | null): void {
  if (stored) assertStoredPasswordsReusable(input, stored);
  const smtpPassword = input.smtpPassword === undefined ? stored?.smtpPassword : input.smtpPassword;
  if (!smtpPassword && input.smtpPassword !== null) {
    throw badRequest('Enter the password for this mailbox.');
  }
  const imapPassword = input.imapPassword === undefined ? stored?.imapPassword : input.imapPassword;
  if (input.imapHost && !imapPassword) {
    throw badRequest('Enter the IMAP password for bounce reading.');
  }
  if (input.smtpPassword || input.imapPassword) requireEncryptionKey();
}

/** The SMTP mailbox write: plain-string secrets (CA-3); an absent password keeps the stored one. */
function smtpMailboxData(
  input: SaveSmtpMailboxInput,
  existing: MailboxRow | null
): Record<string, unknown> {
  assertPasswordsAvailable(input, existing?.kind === 'SMTP' ? existing : null);

  const data: Record<string, unknown> = {
    kind: 'SMTP',
    status: input.smtpPassword === null ? 'DISCONNECTED' : 'ACTIVE',
    lastErrorCode: null,
    fromAddress: input.fromAddress,
    fromName: input.fromName,
    ...pickSmtpEndpoint(input),
    smtpUsername: input.smtpUsername,
    imapHost: input.imapHost,
    imapPort: input.imapHost ? input.imapPort : null,
    imapUsername: input.imapHost ? input.imapUsername : null,
    accountAddress: null,
    refreshToken: null,
    grantedScopes: [],
    oauthAccountId: null,
    oauthApiDomain: null,
  };
  if (input.smtpPassword !== undefined) data.smtpPassword = input.smtpPassword;
  if (!input.imapHost) data.imapPassword = null;
  else if (input.imapPassword !== undefined) data.imapPassword = input.imapPassword;
  if (!existing) {
    data.smtpPassword ??= null;
    data.imapPassword ??= null;
  }
  if (existing && imapAccountChanged(existing, input)) {
    // The bounce cursor belongs to the old account: UIDVALIDITY is not an
    // account identity, so a kept cursor could skip the new account's reports.
    Object.assign(data, { imapUidValidity: null, imapLastUid: null, scanCursorAt: null });
  }
  return data;
}

function imapAccountChanged(existing: MailboxRow, input: SaveSmtpMailboxInput): boolean {
  return (
    existing.kind !== 'SMTP' ||
    existing.imapHost !== input.imapHost ||
    existing.imapUsername !== (input.imapHost ? input.imapUsername : null)
  );
}

// ─── Router ─────────────────────────────────────────────────────────────────

export const emailMailboxRouter = createTRPCRouter({
  getMine: tenantProcedure.query(async ({ ctx }): Promise<MyMailboxDto> => {
    assertTenantContext(ctx);
    const c = ctx as unknown as EmailRouterCtx;
    const { transports } = emailRuntimeDeps(c);
    const row = await findMailbox(c, 'USER');
    return {
      mailbox: row ? toMailboxDto(row, { includeConnection: true }) : null,
      providersAvailable: { ...transports.oauthConfigured },
      googleClientId: googleClientId(transports),
    };
  }),

  /** Who a new email would go out as, by the same rules as a send (no connection details). */
  sendingIdentity: tenantProcedure.query(async ({ ctx }): Promise<SendingIdentityDto> => {
    assertTenantContext(ctx);
    const { resolved } = await resolveSender(ctx as unknown as EmailRouterCtx);
    if ('refusal' in resolved) {
      const refusal = resolved.refusal === 'MAILBOX_ERROR' ? 'MAILBOX_ERROR' : 'NO_MAILBOX';
      return { address: null, name: null, scope: null, refusal };
    }
    const { mailbox } = resolved;
    return {
      address: mailbox.fromAddress,
      name: mailbox.fromName ?? null,
      scope: mailbox.scope === 'TENANT' ? 'TENANT' : 'USER',
      refusal: null,
    };
  }),

  getTenant: tenantProcedure.query(async ({ ctx }): Promise<MailboxDto | null> => {
    assertTenantContext(ctx);
    const c = ctx as unknown as EmailRouterCtx;
    assertEmailAdmin(c, RESOURCE, 'getTenant');
    const row = await findMailbox(c, 'TENANT');
    return row ? toMailboxDto(row, { includeConnection: true }) : null;
  }),

  saveSmtp: verifiedTenantProcedure
    .input(saveSmtpMailboxInputSchema)
    .mutation(async ({ ctx, input }): Promise<MailboxDto> => {
      assertTenantContext(ctx);
      const c = ctx as unknown as EmailRouterCtx;
      assertScopeAllowed(c, input.scope, 'saveSmtp');
      if (input.smtpPassword !== null) {
        // The identity a mailbox sends and reads as: the from address and any address-shaped login.
        assertIdentitiesAllowed(c.tenant.tenantId, input);
        for (const address of [input.fromAddress, input.smtpUsername, input.imapUsername]) {
          assertPersonalConfirmed(address, input.acceptPersonal, input.scope);
        }
      }
      const existing = await findMailbox(c, input.scope);
      const data = smtpMailboxData(input, existing);
      if (data.status === 'ACTIVE') {
        // MVP-001: saved as working only when it works; a failed sign-in is saved as ERROR
        // with its code, so the mailbox never looks ready while it cannot send.
        // The same per-user limit as the settings test: every sign-in is an outbound connection.
        consumeConnectionTest(c.tenant.userId, Date.now());
        const secret = (data.smtpPassword as string | undefined) ?? existing?.smtpPassword ?? '';
        const code = await smtpFailure(emailRuntimeDeps(c).transports, input, secret);
        if (code) Object.assign(data, { status: 'ERROR', lastErrorCode: code });
      }

      const row = await writeMailbox(c, existing, ownerFor(c, input.scope), data);
      auditEmail(c, existing ? 'UPDATE' : 'CREATE', RESOURCE, row.id, {
        scope: input.scope,
        kind: 'SMTP',
        smtpPassword: secretAudit(input.smtpPassword),
        imapPassword: secretAudit(input.imapHost ? input.imapPassword : null),
      });
      return toMailboxDto(row, { includeConnection: true });
    }),

  /**
   * Tries settings before they are saved, so a mistake shows up while the form is
   * still open. Nothing is written; a saved password is only reused under the same
   * rule as saving it.
   */
  testSmtpSettings: verifiedTenantProcedure
    .input(saveSmtpMailboxInputSchema)
    .mutation(async ({ ctx, input }): Promise<ConnectionTestResultDto> => {
      assertTenantContext(ctx);
      const c = ctx as unknown as EmailRouterCtx;
      assertScopeAllowed(c, input.scope, 'testSmtpSettings');
      consumeConnectionTest(c.tenant.userId, Date.now());
      const existing = await findMailbox(c, input.scope);
      const stored = existing?.kind === 'SMTP' ? existing : null;
      // Testing needs something to sign in with. Only an absent password may reuse the saved
      // one, and assertPasswordsAvailable has checked that it stays with its own server.
      if (input.smtpPassword === null) throw badRequest('Enter the password for this mailbox.');
      assertPasswordsAvailable(input, stored);
      const smtpSecret =
        input.smtpPassword === undefined ? (stored?.smtpPassword ?? '') : input.smtpPassword;
      const imapSecret =
        input.imapPassword === undefined
          ? (stored?.imapPassword ?? '')
          : (input.imapPassword ?? '');
      const { transports } = emailRuntimeDeps(c);
      const smtpCode = await smtpFailure(transports, input, smtpSecret);
      if (smtpCode) return { ok: false, code: smtpCode };
      try {
        if (input.imapHost) {
          await transports.imap.verify({
            host: input.imapHost,
            port: input.imapPort ?? 0,
            username: input.imapUsername ?? '',
            password: imapSecret,
          });
        }
        return { ok: true, code: null };
      } catch (error) {
        const code = error instanceof MailboxTransportError ? error.code : 'CONNECT_FAILED';
        return { ok: false, code };
      }
    }),

  testConnection: verifiedTenantProcedure
    .input(mailboxScopeInputSchema)
    .mutation(async ({ ctx, input }): Promise<ConnectionTestResultDto> => {
      assertTenantContext(ctx);
      const c = ctx as unknown as EmailRouterCtx;
      assertScopeAllowed(c, input.scope, 'testConnection');
      consumeConnectionTest(c.tenant.userId, Date.now());
      const { transports } = emailRuntimeDeps(c);
      const row = await findMailbox(c, input.scope);
      if (!row) throw mailboxNotFound();
      // A mailbox connected before the tenant had an allowlist is not brought back by a passing test.
      if (row.status !== 'DISCONNECTED') {
        assertIdentitiesAllowed(c.tenant.tenantId, row);
      }

      let code: MailboxErrorCode | null = null;
      // The credential version tested (an OAuth refresh may rotate it on).
      let testedVersion = row.tokenVersion;
      try {
        if (row.kind === 'SMTP') {
          await transports.smtp.verify({
            ...smtpEndpointConfig(row),
            ...smtpAccountConfig(row),
          });
          if (row.imapHost && row.imapPassword) {
            await transports.imap.verify({
              host: row.imapHost,
              port: row.imapPort ?? 0,
              username: row.imapUsername ?? '',
              password: row.imapPassword,
            });
          }
        } else {
          testedVersion = await checkOAuthMailbox(c.prismaWithTenant, row, transports, new Date());
        }
      } catch (error) {
        code = error instanceof MailboxTransportError ? error.code : 'CONNECT_FAILED';
      }

      if (code === null || code === 'AUTH_FAILED' || code === 'TOKEN_REVOKED') {
        // Only the credentials tested: a save, reconnect or disconnect meanwhile stands.
        await c.prismaWithTenant.emailMailbox.updateMany({
          where: { id: row.id, tenantId: c.tenant.tenantId, tokenVersion: testedVersion },
          data:
            code === null
              ? { status: 'ACTIVE', lastErrorCode: null, ...freshScanState() }
              : { status: 'ERROR', lastErrorCode: code },
        });
      }
      return { ok: code === null, code };
    }),

  oauthStart: verifiedTenantProcedure
    .input(oauthStartInputSchema)
    .mutation(async ({ ctx, input }): Promise<{ url: string }> => {
      assertTenantContext(ctx);
      const c = ctx as unknown as EmailRouterCtx;
      assertScopeAllowed(c, input.scope, 'oauthStart');
      const { transports } = emailRuntimeDeps(c);
      if (!transports.oauthConfigured[input.provider]) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Signing in with this provider is not configured on this server.',
        });
      }
      requireEncryptionKey();
      const readCheck =
        input.provider === 'GMAIL' && input.readCheck === true && input.sendOnly !== true;
      const checked = readCheck ? await findMailbox(c, input.scope) : null;
      let mark = input.provider === 'GMAIL' ? CONNECT_STATE_PREFIX : '';
      if (readCheck) mark = `${READ_CHECK_STATE_PREFIX}${readCheckBinding(checked)}.`;
      const state = mark + randomBytes(32).toString('base64url');
      const { verifier, challenge } = createPkcePair();
      await c.prismaWithTenant.emailOAuthState.create({
        data: {
          tenantId: c.tenant.tenantId,
          userId: c.tenant.userId,
          scope: input.scope,
          provider: input.provider,
          stateHash: stateHash(state),
          codeVerifier: verifier,
          acceptPersonal: input.acceptPersonal === true,
          expiresAt: new Date(Date.now() + EMAIL_LIMITS.oauthStateTtlMinutes * 60_000),
        },
      });
      const consent = {
        state,
        codeChallenge: challenge,
        sendOnly: input.sendOnly === true,
        readCheck,
        loginHint: checked?.accountAddress,
      };
      const url = connectStartUrl(transports, input.provider, consent);
      if (!url) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Not configured.' });
      return { url };
    }),

  oauthComplete: verifiedTenantProcedure
    .input(oauthCompleteInputSchema)
    .mutation(async ({ ctx, input }): Promise<MailboxDto> => {
      assertTenantContext(ctx);
      const c = ctx as unknown as EmailRouterCtx;
      const where = {
        tenantId: c.tenant.tenantId,
        userId: c.tenant.userId,
        provider: input.provider,
      };
      const invalid = () =>
        new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This connection link has expired. Start again.',
        });

      // Read through Prisma (decrypts the verifier), then consume it exactly once.
      const saved: {
        id: string;
        scope: MailboxScope;
        codeVerifier: string;
        acceptPersonal: boolean;
        expiresAt: Date;
      } | null = await c.prismaWithTenant.emailOAuthState.findFirst({
        where: { stateHash: stateHash(input.state), ...where },
      });
      if (!saved) throw invalid();
      const consumed = await c.prismaWithTenant.emailOAuthState.deleteMany({
        where: { id: saved.id, ...where },
      });
      if (consumed.count !== 1 || saved.expiresAt.getTime() <= Date.now()) throw invalid();
      if (input.provider === 'GMAIL' && !isMarkedGmailState(input.state)) throw invalid();
      assertScopeAllowed(c, saved.scope, 'oauthComplete');

      const { transports } = emailRuntimeDeps(c);
      if (!transports.oauthConfigured[input.provider]) throw invalid();
      let account;
      try {
        const exchange = {
          code: input.code,
          verifier: saved.codeVerifier,
          accountsServer: input.accountsServer ?? null,
        };
        account = await connectAccount(transports, input.provider, exchange, new Date());
      } catch (error) {
        const code = error instanceof MailboxTransportError ? error.code : 'AUTH_FAILED';
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `${code}: The mailbox could not be connected.`,
        });
      }

      // A Google grant is shared with the calendar: it is given back only when nothing else in the tenant
      // (a calendar connection or another mailbox) holds a token for the same account.
      const giveBack = () => giveBackUnlessInUse(c, input.provider, account);

      const existing = await findMailbox(c, saved.scope);
      try {
        // Before the other checks: "Check again" never offers to connect a different account.
        if (
          input.state.startsWith(READ_CHECK_STATE_PREFIX) &&
          !(await isCheckedAccount(input.state, existing, account, transports, new Date()))
        ) {
          throw badRequest(
            'DIFFERENT_ACCOUNT: Could not confirm the connected Google account. Nothing was changed.'
          );
        }
        assertMailboxAllowed(c.tenant.tenantId, account.address);
        assertPersonalConfirmed(account.address, saved.acceptPersonal, saved.scope);
      } catch (refusal) {
        await giveBack();
        throw refusal;
      }

      if (!hasRequiredScopes(input.provider, account.scopes)) {
        await giveBack();
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'MISSING_PERMISSIONS: Allow both sending email and reading bounce reports, then connect again.',
        });
      }

      requireEncryptionKey();
      // MVP-013: a Gmail connection is identified for the calendar by Google's immutable id. A failed
      // lookup keeps the mail working, but the calendar stays off (NEEDS_RECONNECT shows the reconnect
      // card) until a connect captures it. An id is never inherited from the stored one by address: an
      // address can be given to another account, and it is never the calendar key itself.
      const subject = account.oauthAccountId;
      const row = await writeMailbox(c, existing, ownerFor(c, saved.scope), {
        kind: input.provider,
        status: 'ACTIVE',
        lastErrorCode: null,
        fromAddress: account.address,
        fromName: null,
        accountAddress: account.address,
        refreshToken: account.refreshToken,
        grantedScopes: account.scopes,
        oauthAccountId: subject,
        oauthApiDomain: account.oauthApiDomain,
        ...NO_SMTP_ENDPOINT,
        ...NO_SMTP_ACCOUNT,
        imapHost: null,
        imapPort: null,
        imapUsername: null,
        imapPassword: null,
        imapUidValidity: null,
        imapLastUid: null,
        scanCursorAt: null,
      }).catch(async (error: unknown) => {
        // Not stored (a racing connect or save): the new grant is given back.
        await giveBack();
        throw error;
      });
      auditEmail(c, existing ? 'UPDATE' : 'CREATE', RESOURCE, row.id, {
        scope: saved.scope,
        kind: input.provider,
        refreshToken: 'set',
      });
      // INT-02: the calendar is its own connection. A user who connects Gmail and grants the calendar
      // permission gets it without a second step, but only if they have no calendar connection yet
      // (a calendar they disconnected is not brought back). Mail is already stored; this never fails it.
      if (input.provider === 'GMAIL' && saved.scope === 'USER' && subject) {
        await adoptCalendarGrant(
          c,
          {
            subject,
            address: account.address,
            refreshToken: account.refreshToken,
            scopes: account.scopes,
          },
          { id: row.id, tokenVersion: row.tokenVersion }
        ).catch((error: unknown) =>
          console.warn('[calendar] could not record the calendar connection', errorCause(error))
        );
      }
      return toMailboxDto(row, { includeConnection: true });
    }),

  disconnect: verifiedTenantProcedure
    .input(mailboxScopeInputSchema)
    .mutation(async ({ ctx, input }): Promise<{ disconnected: true }> => {
      assertTenantContext(ctx);
      const c = ctx as unknown as EmailRouterCtx;
      assertScopeAllowed(c, input.scope, 'disconnect');
      const row = await findMailbox(c, input.scope);
      if (!row) throw mailboxNotFound();
      // Cleared first, and only if these are still the credentials read: a
      // reconnect or save made meanwhile stands (CONFLICT), and only the grant
      // actually disconnected is revoked.
      await c.prismaWithTenant.emailMailbox
        .update({
          where: { id: row.id, tenantId: row.tenantId, tokenVersion: row.tokenVersion },
          data: {
            status: 'DISCONNECTED',
            lastErrorCode: null,
            smtpPassword: null,
            imapPassword: null,
            refreshToken: null,
            imapUidValidity: null,
            imapLastUid: null,
            scanCursorAt: null,
            tokenVersion: { increment: 1 },
            // An in-flight bounce scan loses its lease and writes nothing back.
            lockedUntil: null,
          },
        })
        .catch((err: unknown) => {
          if (prismaErrorCode(err) === 'P2025') {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'This mailbox was just changed. Reload and try again.',
            });
          }
          throw err;
        });
      // A Gmail grant is returned only when nothing else in the tenant (the calendar, another mailbox of
      // any scope) holds a token for the same account (INT-02). Unsure (no id, no address): not returned.
      if (row.kind === 'GMAIL') {
        // Never a call to Google from a request: a marker is recorded, and the background job gives the
        // grant back later if no mailbox or calendar connection holds it.
        await scheduleGoogleGrantRevocation(
          c.prismaWithTenant,
          row.tenantId,
          { providerAccountId: row.oauthAccountId, accountAddress: row.accountAddress },
          row.refreshToken
        );
      } else {
        await revokeGrant(emailRuntimeDeps(c).transports, row);
      }
      auditEmail(c, 'UPDATE', RESOURCE, row.id, { scope: input.scope, disconnected: true });
      return { disconnected: true };
    }),
});
