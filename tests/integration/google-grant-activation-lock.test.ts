/**
 * INT-02 (ADR-090), round 8 follow-up: the mailbox connect activates a Google grant, so it takes the same
 * per-(tenant, Google account) lock the calendar connect and every revoke take. Otherwise a mailbox
 * connect landing between a revoke's check for other holders and its revoke has its grant taken away.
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
import { revokeGoogleGrantUnlessInUse } from '../../apps/api/src/modules/calendar/calendar-connection-grant';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeDb('a mailbox connect activates its Google grant under the account lock', () => {
  const run = randomUUID().slice(0, 8);
  const tenantId = `grantlock-${run}`;
  const key = randomBytes(32);
  let plain: PrismaClient;
  let encrypted: PrismaClient;
  let seq = 0;

  const googleFor = (sub: string, address: string) => ({
    clientId: 'client-id-placeholder',
    authorizationUrl: vi.fn(),
    exchangeCode: vi.fn(async () => ({
      accessToken: 'at',
      refreshToken: ['mail', 'token', sub].join('-'),
      expiresAt: new Date(Date.now() + 3_600_000),
      scopes: SCOPES,
    })),
    accountAddress: vi.fn(async () => address),
    accountSubject: vi.fn(async () => sub),
    revoke: vi.fn(async () => undefined),
    refresh: vi.fn(),
  });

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

  async function addUser() {
    const userId = `${tenantId}-u-${++seq}`;
    await plain.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid` } });
    return userId;
  }

  /** Starts a mailbox connect for `userId` and returns the call's promise. */
  async function connectMailbox(userId: string, google: ReturnType<typeof googleFor>, db: unknown) {
    const state = `gm.${randomBytes(32).toString('base64url')}`;
    await encrypted.emailOAuthState.create({
      data: {
        tenantId,
        userId,
        scope: 'USER',
        provider: 'GMAIL',
        stateHash: createHash('sha256').update(state).digest('hex'),
        codeVerifier: 'v'.repeat(43),
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    const ctx = {
      prisma: db,
      prismaWithTenant: db,
      tenant: { tenantId, tenantType: 'user', userId, role: 'USER', canAccessAllTenantData: false },
      user: {
        userId,
        email: `${userId}@example.invalid`,
        role: 'USER',
        tenantId,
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
    return emailMailboxRouter
      .createCaller(ctx)
      .oauthComplete({ provider: 'GMAIL', code: 'c'.repeat(20), state });
  }

  beforeAll(async () => {
    vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', key.toString('base64'));
    plain = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    encrypted = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DB_URL }),
    }).$extends(fieldEncryptionExtension({ key })) as unknown as PrismaClient;
    await plain.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
  });

  afterAll(async () => {
    await plain.emailOAuthState.deleteMany({ where: { tenantId } });
    await plain.emailMailbox.deleteMany({ where: { tenantId } });
    await plain.calendarConnection.deleteMany({ where: { tenantId } });
    await plain.providerConnection.deleteMany({ where: { tenantId } });
    await plain.user.deleteMany({ where: { tenantId } });
    await plain.tenant.deleteMany({ where: { id: tenantId } });
    await plain.$disconnect();
    vi.unstubAllEnvs();
  });

  it('a mailbox connect that lands between the revoke check and the revoke keeps its grant', async () => {
    const userId = await addUser();
    const sub = `sub-land-${run}`;
    const address = `land-${run}@example.invalid`;
    const google = googleFor(sub, address);
    const revoke = vi.fn(async () => undefined);
    let competing: Promise<boolean> = Promise.resolve(false);
    // Just before the mailbox row is written, a revoke for the same account starts on its own
    // connection. Without the shared lock its check runs now, sees no holder, and revokes at once.
    const db = hooked(async () => {
      competing = revokeGoogleGrantUnlessInUse(
        encrypted,
        tenantId,
        { providerAccountId: sub, accountAddress: address },
        revoke
      );
      await pause(500);
    });

    await connectMailbox(userId, google, db);
    await competing;

    const mailbox = await plain.emailMailbox.findFirstOrThrow({ where: { tenantId, userId } });
    expect(mailbox).toMatchObject({ status: 'ACTIVE', oauthAccountId: sub });
    expect(revoke).not.toHaveBeenCalled();
  });

  it('waits for a revoke that holds the account lock, instead of landing in the middle of it', async () => {
    const userId = await addUser();
    const sub = `sub-wait-${run}`;
    const address = `wait-${run}@example.invalid`;
    const google = googleFor(sub, address);
    const events: string[] = [];
    let started: () => void = () => undefined;
    const inRevoke = new Promise<void>((resolve) => (started = resolve));
    const revoking = revokeGoogleGrantUnlessInUse(
      encrypted,
      tenantId,
      { providerAccountId: sub, accountAddress: address },
      async () => {
        started();
        await pause(600);
        events.push('revoked');
      }
    );
    await inRevoke;

    const connected = connectMailbox(
      userId,
      google,
      hooked(async () => void events.push('mailbox-write'))
    );
    await Promise.all([revoking, connected]);

    expect(events).toEqual(['revoked', 'mailbox-write']);
  });
});
