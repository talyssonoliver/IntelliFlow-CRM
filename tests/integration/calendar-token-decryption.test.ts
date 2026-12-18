/**
 * INT-02 / INT-03: the calendar credential's refresh token is encrypted at rest, and the field
 * encryption extension decrypts only top-level reads, never a nested `include`. These tests use the real
 * extension with a test key on a real database, so a ciphertext that reaches Google fails here:
 * - the sync gives the refresh call the plain token;
 * - a disconnect and an account switch never call Google revoke (owner 15/12/2026).
 *
 * Skips cleanly when DATABASE_URL is not set.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { encryptField, fieldEncryptionExtension } from '../../packages/db/src/field-encryption';
import { runCalendarSync } from '../../apps/api/src/modules/calendar/google-calendar-sync';
import { calendarConnectionRouter } from '../../apps/api/src/modules/calendar/calendar-connection.router';
import { FakeGoogle } from '../../apps/api/src/modules/calendar/__tests__/google-calendar-harness';
import { __resetAccessTokenCache } from '../../apps/api/src/modules/email/mailbox-transport';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';

describeDb('calendar credential tokens through the field encryption extension', () => {
  const run = randomUUID().slice(0, 8);
  const tenantId = `caltok-${run}`;
  const otherTenantId = `caltok-o-${run}`;
  const key = randomBytes(32);
  // Built at runtime: nothing secret-shaped in the source.
  const tokenOf = (name: string) => ['plain', name, run].join('-');
  let plain: PrismaClient;
  let encrypted: PrismaClient;
  let seq = 0;

  function googleClient(over: Record<string, unknown> = {}) {
    return {
      clientId: 'client-id-placeholder',
      refresh: vi.fn(async (token: string) => ({
        accessToken: 'access',
        refreshToken: token,
        expiresAt: new Date(Date.now() + 3_600_000),
        scopes: ['openid', CALENDAR_SCOPE],
      })),
      revoke: vi.fn(async () => undefined),
      authorizationUrl: vi.fn(),
      exchangeCode: vi.fn(),
      accountAddress: vi.fn(),
      accountSubject: vi.fn(),
      ...over,
    };
  }
  const transportsOf = (google: ReturnType<typeof googleClient>) => ({
    smtp: {} as never,
    imap: {} as never,
    oauth: () => google,
    zoho: null,
    oauthConfigured: { GMAIL: true, MICROSOFT: false, ZOHO: false },
  });

  /** A user with a calendar connection whose credential is sealed with the test key. */
  async function addUser(name: string, sub: string | null, address: string | null) {
    const userId = `${tenantId}-${name}-${++seq}`;
    await plain.user.create({
      data: { id: userId, tenantId, email: `${userId}@example.invalid` },
    });
    const credential = await plain.providerConnection.create({
      data: {
        tenantId,
        scope: 'USER',
        userId,
        provider: 'GOOGLE',
        accountAddress: address,
        providerAccountId: sub,
        refreshToken: encryptField(tokenOf(name), key),
        grantedScopes: ['openid', CALENDAR_SCOPE],
      },
    });
    const calendar = await plain.calendarConnection.create({
      data: { tenantId, userId, connectionId: credential.id },
    });
    return { userId, credentialId: credential.id, calendarId: calendar.id, token: tokenOf(name) };
  }

  const ctxFor = (userId: string, google: ReturnType<typeof googleClient>) =>
    ({
      prisma: encrypted,
      prismaWithTenant: encrypted,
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
      adapters: { mailboxTransports: transportsOf(google) },
    }) as never;

  beforeAll(async () => {
    vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', key.toString('base64'));
    plain = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    encrypted = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DB_URL }),
    }).$extends(fieldEncryptionExtension({ key })) as unknown as PrismaClient;
    for (const id of [tenantId, otherTenantId]) {
      await plain.tenant.create({ data: { id, name: id, slug: id } });
    }
  });

  afterAll(async () => {
    const tenants = [tenantId, otherTenantId];
    await plain.calendarOAuthState.deleteMany({ where: { tenantId: { in: tenants } } });
    await plain.calendarEventLink.deleteMany({ where: { tenantId: { in: tenants } } });
    await plain.calendarConnection.deleteMany({ where: { tenantId: { in: tenants } } });
    await plain.providerConnection.deleteMany({ where: { tenantId: { in: tenants } } });
    await plain.emailMailbox.deleteMany({ where: { tenantId: { in: tenants } } });
    await plain.user.deleteMany({ where: { tenantId: { in: tenants } } });
    await plain.tenant.deleteMany({ where: { id: { in: tenants } } });
    await plain.$disconnect();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    __resetAccessTokenCache();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('the sync refreshes with the plain token, never the ciphertext', async () => {
    const mine = await addUser('sync', `sub-sync-${run}`, `sync-${run}@example.invalid`);
    const google = googleClient();
    const gateway = new FakeGoogle();
    // The claim is narrowed to this file's connection; every other query goes to the encrypting client.
    const claim = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.reduce(
        (acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ''),
        ''
      );
      if (!text.includes('calendar_connections')) return encrypted.$queryRaw(strings, ...values);
      const narrowed = text.replace(
        'ORDER BY cc."nextSyncAt"',
        `AND cc.id = $${values.length + 1} ORDER BY cc."nextSyncAt"`
      );
      if (narrowed === text) throw new Error('the claim query changed: narrow it again here');
      return plain.$queryRawUnsafe(narrowed, ...values, mine.calendarId);
    };
    const prisma = new Proxy(encrypted, {
      get(target, prop) {
        if (prop === '$queryRaw') return claim;
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const report = await runCalendarSync({
      prisma,
      transports: transportsOf(google) as never,
      now: () => new Date(),
      gatewayFor: () => gateway,
    });

    expect(report.mailboxesSynced).toBe(1);
    expect(google.refresh).toHaveBeenCalledTimes(1);
    const sent = (google.refresh.mock.calls[0] as unknown[])[0] as string;
    expect(sent).toBe(mine.token);
    expect(sent.startsWith('v1:')).toBe(false);
  });

  it('a connection whose token cannot be decrypted costs only itself its round (#1627)', async () => {
    const good = await addUser('undec-good', `sub-ug-${run}`, `ug-${run}@example.invalid`);
    const bad = await addUser('undec-bad', `sub-ub-${run}`, `ub-${run}@example.invalid`);
    // Sealed with another key, as after a key change or a restored row.
    await plain.providerConnection.update({
      where: { id: bad.credentialId },
      data: { refreshToken: encryptField(tokenOf('undec-bad'), randomBytes(32)) },
    });
    const google = googleClient();
    const claim = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.reduce(
        (acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ''),
        ''
      );
      if (!text.includes('calendar_connections')) return encrypted.$queryRaw(strings, ...values);
      const narrowed = text.replace(
        'ORDER BY cc."nextSyncAt"',
        `AND cc.id = ANY($${values.length + 1}::text[]) ORDER BY cc."nextSyncAt"`
      );
      if (narrowed === text) throw new Error('the claim query changed: narrow it again here');
      return plain.$queryRawUnsafe(narrowed, ...values, [bad.calendarId, good.calendarId]);
    };
    const prisma = new Proxy(encrypted, {
      get(target, prop) {
        if (prop === '$queryRaw') return claim;
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const report = await runCalendarSync({
      prisma,
      transports: transportsOf(google) as never,
      now: () => new Date(),
      gatewayFor: () => new FakeGoogle(),
    });

    expect(report.mailboxesSynced).toBe(1);
    expect(google.refresh).toHaveBeenCalledTimes(1);
    expect((google.refresh.mock.calls[0] as unknown[])[0]).toBe(good.token);
    // The bad connection is released, not marked: its lease is gone and its status is untouched.
    const row = await plain.calendarConnection.findUniqueOrThrow({ where: { id: bad.calendarId } });
    expect(row.lockedUntil).toBeNull();
    expect(row.status).toBe('ACTIVE');
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain(bad.calendarId);
    expect(logged).not.toContain(bad.token);
    expect(logged).not.toMatch(/v1:/);
  });

  it('disconnect deletes our token and never calls Google revoke', async () => {
    const mine = await addUser('disc', `sub-disc-${run}`, `disc-${run}@example.invalid`);
    const google = googleClient();

    await calendarConnectionRouter.createCaller(ctxFor(mine.userId, google)).disconnect();

    expect(google.revoke).not.toHaveBeenCalled();
    const credential = await plain.providerConnection.findFirstOrThrow({
      where: { id: mine.credentialId },
    });
    expect(credential).toMatchObject({ status: 'DISCONNECTED', refreshToken: null });
  });

  it('moving to another Google account deletes the old token, stores the new one and revokes nothing', async () => {
    const mine = await addUser('move', `sub-old-${run}`, `old-${run}@example.invalid`);
    const newToken = tokenOf('moved-to');
    const google = googleClient({
      exchangeCode: vi.fn(async () => ({
        accessToken: 'at',
        refreshToken: newToken,
        expiresAt: new Date(Date.now() + 3_600_000),
        scopes: ['openid', CALENDAR_SCOPE],
      })),
      accountAddress: vi.fn(async () => `new-${run}@example.invalid`),
      accountSubject: vi.fn(async () => `sub-new-${run}`),
    });
    const state = 'cal_' + randomBytes(32).toString('base64url');
    await encrypted.calendarOAuthState.create({
      data: {
        tenantId,
        userId: mine.userId,
        provider: 'GOOGLE',
        stateHash: createHash('sha256').update(state).digest('hex'),
        codeVerifier: 'v'.repeat(43),
        expiresAt: new Date(Date.now() + 600_000),
      },
    });

    const overview = await calendarConnectionRouter
      .createCaller(ctxFor(mine.userId, google))
      .oauthComplete({ provider: 'GOOGLE', code: 'c'.repeat(20), state });

    expect(overview.connection.state).toBe('ON');
    expect(google.revoke).not.toHaveBeenCalled();
    const now = await encrypted.calendarConnection.findFirstOrThrow({
      where: { id: mine.calendarId },
    });
    const stored = await encrypted.providerConnection.findFirstOrThrow({
      where: { id: now.connectionId },
    });
    expect(stored.refreshToken).toBe(newToken);
    expect(stored.providerAccountId).toBe(`sub-new-${run}`);
    const old = await plain.providerConnection.findFirstOrThrow({
      where: { id: mine.credentialId },
    });
    expect(old).toMatchObject({ status: 'DISCONNECTED', refreshToken: null });
  });

  it('a connect and a disconnect racing leave one consistent row, and never call Google revoke', async () => {
    for (let round = 0; round < 6; round++) {
      const sub = `sub-race-${round}-${run}`;
      const address = `race-${round}-${run}@example.invalid`;
      const mine = await addUser(`race${round}`, sub, address);
      const newToken = tokenOf(`raced-${round}`);
      const google = googleClient({
        exchangeCode: vi.fn(async () => ({
          accessToken: 'at',
          refreshToken: newToken,
          expiresAt: new Date(Date.now() + 3_600_000),
          scopes: ['openid', CALENDAR_SCOPE],
        })),
        accountAddress: vi.fn(async () => address),
        accountSubject: vi.fn(async () => sub),
      });
      const state = 'cal_' + randomBytes(32).toString('base64url');
      await encrypted.calendarOAuthState.create({
        data: {
          tenantId,
          userId: mine.userId,
          provider: 'GOOGLE',
          stateHash: createHash('sha256').update(state).digest('hex'),
          codeVerifier: 'v'.repeat(43),
          expiresAt: new Date(Date.now() + 600_000),
        },
      });
      const caller = calendarConnectionRouter.createCaller(ctxFor(mine.userId, google));

      const results = await Promise.allSettled([
        caller.oauthComplete({ provider: 'GOOGLE', code: 'c'.repeat(20), state }),
        caller.disconnect(),
      ]);

      // Whatever order they ran in, the user has one calendar row, and it agrees with its credential.
      const calendars = await plain.calendarConnection.findMany({
        where: { tenantId, userId: mine.userId },
      });
      expect(calendars).toHaveLength(1);
      const credential = await plain.providerConnection.findFirstOrThrow({
        where: { id: calendars[0].connectionId },
      });
      if (calendars[0].status === 'DISCONNECTED') {
        expect(credential).toMatchObject({ status: 'DISCONNECTED', refreshToken: null });
      } else {
        expect(credential.status).toBe('ACTIVE');
        expect(credential.refreshToken).not.toBeNull();
      }
      // A loser, if there is one, is told so (CONFLICT or NOT_FOUND), never left half done.
      for (const result of results) {
        if (result.status === 'rejected') {
          expect(String(result.reason)).toMatch(/CONFLICT|just changed|No calendar is connected/i);
        }
      }
      expect(google.revoke).not.toHaveBeenCalled();
    }
  });
});
