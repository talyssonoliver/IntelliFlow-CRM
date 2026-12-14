/**
 * INT-02 (ADR-090), round 10: Google's revoke is never called from a request or inside a lock. A
 * disconnect records a marker; a background job revokes later, if nothing holds the grant, and a connect
 * that stores a new token for the account clears the marker. A revoke that is under way blocks connects.
 *
 * Real Postgres, real advisory locks: the competing revoke runs on its own connection.
 * Skips cleanly when DATABASE_URL is not set.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { fieldEncryptionExtension } from '../../packages/db/src/field-encryption';
import { emailMailboxRouter } from '../../apps/api/src/modules/email/email-mailbox.router';
import { processGrantRevocations } from '../../apps/api/src/modules/calendar/google-grant-revocations';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeDb('Google grants are given back by a background job, never from a request', () => {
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

  beforeEach(async () => {
    await plain.googleGrantRevocation.deleteMany({ where: { tenantId } });
  });

  afterAll(async () => {
    const ids = [tenantId, otherTenantId];
    await plain.googleGrantRevocation.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.emailOAuthState.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.emailMailbox.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.calendarConnection.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.providerConnection.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.user.deleteMany({ where: { tenantId: { in: ids } } });
    await plain.tenant.deleteMany({ where: { id: { in: ids } } });
    await plain.$disconnect();
    vi.unstubAllEnvs();
  });

  const marker = (where: object) => plain.googleGrantRevocation.findMany({ where });
  const secret = (sub: string) => ['mail', 'token', sub].join('-');
  const clientOf = (google: ReturnType<typeof googleFor>) => ({
    oauth: () => google,
    zoho: null,
  });
  const job = (google: ReturnType<typeof googleFor>, revokeDeadlineMs?: number) =>
    processGrantRevocations({
      prisma: plain,
      transports: clientOf(google) as never,
      now: () => new Date(),
      onlyTenantId: tenantId,
      revokeDeadlineMs,
    });
  const queue = (sub: string, address: string, status = 'PENDING', startedAt?: Date) =>
    plain.googleGrantRevocation.create({
      data: {
        tenantId,
        providerAccountId: sub,
        accountAddress: address,
        refreshToken: secret(sub),
        status,
        startedAt,
      },
    });

  it('a disconnect records a marker and never calls Google', async () => {
    const userId = await addUser();
    const sub = `sub-disc-${run}`;
    const address = `disc-${run}@example.invalid`;
    const google = googleFor(sub, address);
    await connectMailbox(userId, google, encrypted);

    await emailMailboxRouter
      .createCaller(ctxFor(userId, google, encrypted, tenantId))
      .disconnect({ scope: 'USER' });

    expect(google.revoke).not.toHaveBeenCalled();
    const rows = await marker({ tenantId, accountAddress: address });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ providerAccountId: sub, status: 'PENDING' });
    expect(rows[0].requestedAt).toBeInstanceOf(Date);
  });

  it('the job revokes a grant nothing holds, then clears the marker', async () => {
    const sub = `sub-job-${run}`;
    const google = googleFor(sub, `job-${run}@example.invalid`);
    await queue(sub, `job-${run}@example.invalid`);

    const report = await job(google);

    expect(google.revoke).toHaveBeenCalledTimes(1);
    expect(google.revoke).toHaveBeenCalledWith(secret(sub));
    expect(report).toMatchObject({ revoked: 1, cleared: 0 });
    expect(await marker({ providerAccountId: sub })).toHaveLength(0);
  });

  it('the job clears the marker without revoking when a connection holds the grant', async () => {
    const userId = await addUser();
    const sub = `sub-held-${run}`;
    const address = `held-${run}@example.invalid`;
    const google = googleFor(sub, address);
    await connectMailbox(userId, google, encrypted);
    await queue(sub, address);

    const report = await job(google);

    expect(google.revoke).not.toHaveBeenCalled();
    expect(report).toMatchObject({ revoked: 0, cleared: 1 });
    expect(await marker({ providerAccountId: sub })).toHaveLength(0);
  });

  it('a reconnect between the disconnect and the job clears the marker, so nothing is revoked', async () => {
    const userId = await addUser();
    const sub = `sub-back-${run}`;
    const address = `back-${run}@example.invalid`;
    const google = googleFor(sub, address);
    await queue(sub, address);

    await connectMailbox(userId, google, encrypted);

    expect(await marker({ providerAccountId: sub })).toHaveLength(0);
    await job(google);
    expect(google.revoke).not.toHaveBeenCalled();
    expect(await plain.emailMailbox.count({ where: { tenantId, userId, status: 'ACTIVE' } })).toBe(
      1
    );
  });

  it('HIGH revoke-outlives-grant-lock: a connect cannot store a token while a revoke is still in flight', async () => {
    const userId = await addUser();
    const sub = `sub-fly-${run}`;
    const address = `fly-${run}@example.invalid`;
    let release: () => void = () => undefined;
    const google = googleFor(sub, address);
    google.revoke.mockImplementation(
      () => new Promise<void>((resolve) => (release = () => resolve()))
    );
    await queue(sub, address);

    // The job's deadline passes while Google has not answered.
    const report = await job(google, 50);
    expect(report.unresolved).toBe(1);
    expect((await marker({ providerAccountId: sub }))[0].status).toBe('REVOKING');

    // Between the deadline and the end of the call, no active credential can be stored.
    await expect(connectMailbox(userId, googleFor(sub, address), encrypted)).rejects.toThrow(
      /TEMPORARY/
    );
    expect(await plain.emailMailbox.count({ where: { tenantId, userId } })).toBe(0);

    // The call ends: the marker goes, and the connect is accepted again.
    release();
    await pause(300);
    // (The refused connect queued its own marker for the token it was given; that one is only waiting.)
    expect(await marker({ providerAccountId: sub, status: 'REVOKING' })).toHaveLength(0);
    await connectMailbox(userId, googleFor(sub, address), encrypted);
    expect(await plain.emailMailbox.count({ where: { tenantId, userId, status: 'ACTIVE' } })).toBe(
      1
    );
  });

  it('a revoke that was sent long ago and never reported does not block connects for ever', async () => {
    const userId = await addUser();
    const sub = `sub-stale-${run}`;
    const address = `stale-${run}@example.invalid`;
    await queue(sub, address, 'REVOKING', new Date(Date.now() - 3_600_000));

    await connectMailbox(userId, googleFor(sub, address), encrypted);

    expect(await marker({ providerAccountId: sub })).toHaveLength(0);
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

  /** Runs `before` once, just ahead of the second transaction (the calendar adoption's). */
  function gap(before: () => Promise<void>) {
    let calls = 0;
    return new Proxy(encrypted, {
      get(target, prop) {
        if (prop === '$transaction') {
          return async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => {
            calls += 1;
            if (calls === 2) await before();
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

  it('MEDIUM revoked-grant-adopted: a grant with a pending revoke is not adopted', async () => {
    const userId = await addUser();
    const sub = `sub-adopt2-${run}`;
    const address = `adopt2-${run}@example.invalid`;
    const db = gap(async () => void (await queue(sub, address)));

    await connectMailbox(userId, googleFor(sub, address), db);

    expect(await plain.calendarConnection.count({ where: { tenantId, userId } })).toBe(0);
  });

  it('a grant that is not pending and whose mailbox stands is adopted as before', async () => {
    const userId = await addUser();
    const sub = `sub-adopt3-${run}`;
    const address = `adopt3-${run}@example.invalid`;

    await connectMailbox(userId, googleFor(sub, address), encrypted);

    expect(await plain.calendarConnection.count({ where: { tenantId, userId } })).toBe(1);
  });
});
