/**
 * INT-02 (ADR-090), round 10: Aurora never revokes a Google grant (owner 15/12/2026, the rule #1654
 * set for mailboxes). A disconnect only deletes our stored token. A connect checks the token before its
 * transaction, and an adoption checks that the mailbox it follows still stands.
 *
 * Real Postgres, real advisory locks: the competing revoke runs on its own connection.
 * Skips cleanly when DATABASE_URL is not set.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { fieldEncryptionExtension } from '../../packages/db/src/field-encryption';
import { emailMailboxRouter } from '../../apps/api/src/modules/email/email-mailbox.router';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeDb('Google grants are never revoked by Aurora', () => {
  const run = randomUUID().slice(0, 8);
  const tenantId = `grantlock-${run}`;
  const otherTenantId = `grantlock2-${run}`;
  const key = randomBytes(32);
  let plain: PrismaClient;
  let encrypted: PrismaClient;
  let seq = 0;

  /**
   * A Google client for one account. Like Google, it refuses (invalid_grant) to refresh a token that
   * was revoked; `afterExchange` runs after the code was exchanged, before the connect goes on.
   */
  const googleFor = (
    sub: string | null,
    address: string,
    afterExchange?: (token: string) => Promise<void>,
    refreshBehaviour: { delayMs?: number; failWith?: Error } = {}
  ) => {
    const revoked = new Set<string>();
    const token = ['mail', 'token', sub ?? address].join('-');
    return {
      clientId: 'client-id-placeholder',
      authorizationUrl: vi.fn(),
      exchangeCode: vi.fn(async () => {
        await afterExchange?.(token);
        return {
          accessToken: 'at',
          refreshToken: token,
          expiresAt: new Date(Date.now() + 3_600_000),
          scopes: SCOPES,
        };
      }),
      accountAddress: vi.fn(async () => address),
      accountSubject: vi.fn(async () => sub),
      revoke: vi.fn(async (t: string) => void revoked.add(t)),
      refresh: vi.fn(async (t: string) => {
        if (refreshBehaviour.delayMs) await pause(refreshBehaviour.delayMs);
        if (refreshBehaviour.failWith) throw refreshBehaviour.failWith;
        if (revoked.has(t))
          throw Object.assign(new Error('invalid_grant'), { code: 'TOKEN_REVOKED' });
        return { accessToken: 'at', expiresAt: new Date(Date.now() + 3_600_000) };
      }),
    };
  };

  /** The mailbox row's write (create or update), with `before` run once just ahead of it. */
  function hooked(before: () => Promise<void>) {
    let armed = true;
    const fire = async () => {
      if (!armed) return;
      armed = false;
      await before();
    };
    const wrapModel = (model: any) =>
      new Proxy(model, {
        get(m, method) {
          const fn = Reflect.get(m, method, m);
          if ((method !== 'create' && method !== 'update') || typeof fn !== 'function') return fn;
          return async (...args: unknown[]) => {
            await fire();
            return fn.apply(m, args);
          };
        },
      });
    const wrapTx = (tx: any) =>
      new Proxy(tx, {
        get(t, p) {
          const v = Reflect.get(t, p, t);
          if (p === 'emailMailbox') return wrapModel(v);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
    return new Proxy(encrypted, {
      get(target, prop) {
        if (prop === 'emailMailbox') return wrapModel(Reflect.get(target, prop, target));
        if (prop === '$transaction') {
          return (fn: (tx: unknown) => Promise<unknown>, options?: unknown) =>
            (target.$transaction as any)((tx: unknown) => fn(wrapTx(tx)), options);
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  async function addUser(tenant = tenantId) {
    const userId = `${tenant}-u-${++seq}`;
    await plain.user.create({
      data: { id: userId, tenantId: tenant, email: `${userId}@example.invalid` },
    });
    return userId;
  }

  /** Starts a mailbox connect for `userId` and returns the call's promise. */
  async function connectMailbox(
    userId: string,
    google: ReturnType<typeof googleFor>,
    db: unknown,
    tenant = tenantId
  ) {
    const state = `gm.${randomBytes(32).toString('base64url')}`;
    await encrypted.emailOAuthState.create({
      data: {
        tenantId: tenant,
        userId,
        scope: 'USER',
        provider: 'GMAIL',
        stateHash: createHash('sha256').update(state).digest('hex'),
        codeVerifier: 'v'.repeat(43),
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    return emailMailboxRouter
      .createCaller(ctxFor(userId, google, db, tenant))
      .oauthComplete({ provider: 'GMAIL', code: 'c'.repeat(20), state });
  }

  function ctxFor(
    userId: string,
    google: ReturnType<typeof googleFor>,
    db: unknown,
    tenant: string
  ) {
    return {
      prisma: db,
      prismaWithTenant: db,
      tenant: {
        tenantId: tenant,
        tenantType: 'user',
        userId,
        role: 'USER',
        canAccessAllTenantData: false,
      },
      user: {
        userId,
        email: `${userId}@example.invalid`,
        role: 'USER',
        tenantId: tenant,
        emailVerified: true,
      },
      container: {},
      services: {},
      security: {},
      adapters: {
        storageService: {},
        mailboxTransports: {
          smtp: {} as never,
          imap: {} as never,
          oauth: () => google,
          zoho: null,
          oauthConfigured: { GMAIL: true, MICROSOFT: false, ZOHO: false },
        },
      },
    } as never;
  }

  beforeAll(async () => {
    vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', key.toString('base64'));
    plain = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    encrypted = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DB_URL }),
    }).$extends(fieldEncryptionExtension({ key })) as unknown as PrismaClient;
    await plain.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    await plain.tenant.create({
      data: { id: otherTenantId, name: otherTenantId, slug: otherTenantId },
    });
  });

  afterAll(async () => {
    const ids = [tenantId, otherTenantId];
    await plain.emailOAuthState.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.emailMailbox.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.calendarConnection.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.providerConnection.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.user.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.tenant.deleteMany({ where: { id: { in: ids } } });
    await plain.$disconnect();
    vi.unstubAllEnvs();
  });

  it('a mailbox disconnect deletes our token and never calls Google revoke (owner 15/12/2026)', async () => {
    const userId = await addUser();
    const sub = `sub-disc-${run}`;
    const google = googleFor(sub, `disc-${run}@example.invalid`);
    await connectMailbox(userId, google, encrypted);

    await emailMailboxRouter
      .createCaller(ctxFor(userId, google, encrypted, tenantId))
      .disconnect({ scope: 'USER' });

    expect(google.revoke).not.toHaveBeenCalled();
    const row = await plain.emailMailbox.findFirstOrThrow({ where: { tenantId, userId } });
    expect(row).toMatchObject({ status: 'DISCONNECTED', refreshToken: null });
  });

  it('a refused connect drops its token without revoking it', async () => {
    const userId = await addUser();
    const sub = `sub-refused-${run}`;
    const google = googleFor(sub, `refused-${run}@example.invalid`, undefined, {
      failWith: Object.assign(new Error('invalid_grant'), { code: 'TOKEN_REVOKED' }),
    });

    await expect(connectMailbox(userId, google, encrypted)).rejects.toThrow(/AUTH_FAILED/);

    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('two connects of the same account racing leave one active mailbox', async () => {
    const userId = await addUser();
    const sub = `sub-race-${run}`;
    const address = `race-${run}@example.invalid`;

    const results = await Promise.allSettled([
      connectMailbox(userId, googleFor(sub, address), encrypted),
      connectMailbox(userId, googleFor(sub, address), encrypted),
    ]);

    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const rows = await plain.emailMailbox.findMany({ where: { tenantId, userId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'ACTIVE' });
  });

  it('MEDIUM google-refresh-expires-connect-transaction: a slow valid refresh does not fail the connect', async () => {
    const userId = await addUser();
    const sub = `sub-slow-${run}`;
    const address = `slow-${run}@example.invalid`;
    const google = googleFor(sub, address, undefined, { delayMs: 5_500 });

    await connectMailbox(userId, google, encrypted);

    expect(await plain.emailMailbox.count({ where: { tenantId, userId, status: 'ACTIVE' } })).toBe(
      1
    );
  }, 30_000);

  it('LOW temporary-refresh-error-reported-as-revocation: a rate limit or outage is retryable, a revoked token is a reconnect', async () => {
    const userId = await addUser();
    const sub = `sub-temp-${run}`;
    const address = `temp-${run}@example.invalid`;
    for (const code of ['RATE_LIMITED', 'CONNECT_FAILED']) {
      const google = googleFor(sub, address, undefined, {
        failWith: Object.assign(new Error(code), { code }),
      });
      await expect(connectMailbox(userId, google, encrypted)).rejects.toThrow(/TEMPORARY/);
    }
    const revoked = googleFor(sub, address, undefined, {
      failWith: Object.assign(new Error('invalid_grant'), { code: 'TOKEN_REVOKED' }),
    });
    await expect(connectMailbox(userId, revoked, encrypted)).rejects.toThrow(/AUTH_FAILED/);

    expect(await plain.emailMailbox.count({ where: { tenantId, userId } })).toBe(0);
  });

  /** Runs `before` once, just ahead of the first transaction (the calendar adoption's). */
  function gap(before: () => Promise<void>) {
    let calls = 0;
    return new Proxy(encrypted, {
      get(target, prop) {
        if (prop === '$transaction') {
          return async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => {
            calls += 1;
            if (calls === 1) await before();
            return (target.$transaction as any)(fn, options);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  it('MEDIUM revoked-grant-adopted: a mailbox disconnected before the adoption is not turned into a calendar', async () => {
    const userId = await addUser();
    const sub = `sub-adopt1-${run}`;
    const address = `adopt1-${run}@example.invalid`;
    const db = gap(async () => {
      await plain.emailMailbox.updateMany({
        where: { tenantId, userId },
        data: { status: 'DISCONNECTED', refreshToken: null, tokenVersion: { increment: 1 } },
      });
    });

    await connectMailbox(userId, googleFor(sub, address), db);

    expect(await plain.calendarConnection.count({ where: { tenantId, userId } })).toBe(0);
    expect(await plain.providerConnection.count({ where: { tenantId, userId } })).toBe(0);
  });

  it('a grant whose mailbox stands is adopted as before', async () => {
    const userId = await addUser();
    const sub = `sub-adopt3-${run}`;
    const address = `adopt3-${run}@example.invalid`;

    await connectMailbox(userId, googleFor(sub, address), encrypted);

    expect(await plain.calendarConnection.count({ where: { tenantId, userId } })).toBe(1);
  });
});
