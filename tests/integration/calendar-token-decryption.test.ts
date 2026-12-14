/**
 * INT-02 / INT-03: the calendar credential's refresh token is encrypted at rest, and the field
 * encryption extension decrypts only top-level reads, never a nested `include`. These tests use the real
 * extension with a test key on a real database, so a ciphertext that reaches Google fails here:
 * - the sync gives the refresh call the plain token;
 * - disconnect and an account switch give the revoke call the plain token;
 * - the shared-grant check (googleGrantInUse) sees mail and calendar rows on a real database.
 *
 * Skips cleanly when DATABASE_URL is not set.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { encryptField, fieldEncryptionExtension } from '../../packages/db/src/field-encryption';
import { runCalendarSync } from '../../apps/api/src/modules/calendar/google-calendar-sync';
import { processGrantRevocations } from '../../apps/api/src/modules/calendar/google-grant-revocations';
import { calendarConnectionRouter } from '../../apps/api/src/modules/calendar/calendar-connection.router';
import { googleGrantInUse } from '../../apps/api/src/modules/calendar/calendar-connection-grant';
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
    await plain.googleGrantRevocation.deleteMany({ where: { tenantId: { in: tenants } } });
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

  /** The background job, for this test's tenants only, reading the sealed marker through the encryption. */
  const runJob = (google: ReturnType<typeof googleClient>, onlyTenantId = tenantId) =>
    processGrantRevocations({
      prisma: encrypted,
      transports: transportsOf(google) as never,
      now: () => new Date(),
      onlyTenantId,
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

  it('disconnect queues the plain token, and the job revokes it', async () => {
    const mine = await addUser('disc', `sub-disc-${run}`, `disc-${run}@example.invalid`);
    const google = googleClient();

    await calendarConnectionRouter.createCaller(ctxFor(mine.userId, google)).disconnect();

    // Never from the request.
    expect(google.revoke).not.toHaveBeenCalled();
    await runJob(google);

    expect(google.revoke).toHaveBeenCalledTimes(1);
    const sent = (google.revoke.mock.calls[0] as unknown[])[0] as string;
    expect(sent).toBe(mine.token);
    expect(sent.startsWith('v1:')).toBe(false);
  });

  it('moving to another Google account queues the old plain token and stores the new one', async () => {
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
    await runJob(google);
    expect(google.revoke).toHaveBeenCalledTimes(1);
    expect((google.revoke.mock.calls[0] as unknown[])[0]).toBe(mine.token);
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

  describe('the same Google account in two tenants shares one grant', () => {
    const shared = `sub-shared-${run}`;
    let holderId: string;

    async function addHolderInOtherTenant() {
      const userId = `${otherTenantId}-holder-${++seq}`;
      await plain.user.create({
        data: { id: userId, tenantId: otherTenantId, email: `${userId}@example.invalid` },
      });
      holderId = (
        await plain.providerConnection.create({
          data: {
            tenantId: otherTenantId,
            scope: 'USER',
            userId,
            provider: 'GOOGLE',
            accountAddress: `shared-${run}@example.invalid`,
            providerAccountId: shared,
            refreshToken: encryptField(tokenOf('holder'), key),
            grantedScopes: ['openid', CALENDAR_SCOPE],
          },
        })
      ).id;
    }

    it('the job keeps the grant while tenant B holds it, and gives it back once B is gone', async () => {
      await addHolderInOtherTenant();
      const first = await addUser('shareda', shared, `shared-${run}@example.invalid`);
      const google = googleClient();

      await calendarConnectionRouter.createCaller(ctxFor(first.userId, google)).disconnect();
      await runJob(google);

      expect(google.revoke).not.toHaveBeenCalled();

      await plain.providerConnection.update({
        where: { id: holderId },
        data: { status: 'DISCONNECTED', refreshToken: null },
      });
      const second = await addUser('sharedb', shared, `shared-${run}@example.invalid`);
      await calendarConnectionRouter.createCaller(ctxFor(second.userId, google)).disconnect();
      await runJob(google);

      expect(google.revoke).toHaveBeenCalledTimes(1);
      expect((google.revoke.mock.calls[0] as unknown[])[0]).toBe(second.token);
    });

    it('a mailbox of another tenant, matched by address when it has no account id, holds it too', async () => {
      const userId = `${otherTenantId}-mb-${++seq}`;
      await plain.user.create({
        data: { id: userId, tenantId: otherTenantId, email: `${userId}@example.invalid` },
      });
      await plain.emailMailbox.create({
        data: {
          tenantId: otherTenantId,
          scope: 'USER',
          userId,
          kind: 'GMAIL',
          status: 'ERROR',
          fromAddress: `addr-${run}@example.invalid`,
          accountAddress: `Addr-${run}@example.invalid`,
          refreshToken: encryptField(tokenOf('mb'), key),
        },
      });

      const unknownId = `other-${run}`;
      const address = `addr-${run}@example.invalid`;
      const rows = await plain.$queryRaw<Array<Record<string, unknown>>>`
        SELECT google_grant_in_use_elsewhere(${unknownId}, ${address}, ${tenantId}) AS in_use`;

      expect(rows).toEqual([{ in_use: true }]);
    });

    it('returns one boolean and nothing else, and is true when the account cannot be identified', async () => {
      const nobody = `nobody-${run}`;
      const rows = await plain.$queryRaw<Array<Record<string, unknown>>>`
        SELECT * FROM google_grant_in_use_elsewhere(${nobody}, ${null}, ${tenantId})`;
      expect(rows).toEqual([{ google_grant_in_use_elsewhere: false }]);
      const unsure = await plain.$queryRaw<Array<Record<string, unknown>>>`
        SELECT * FROM google_grant_in_use_elsewhere(${null}, ${null}, ${tenantId})`;
      expect(unsure).toEqual([{ google_grant_in_use_elsewhere: true }]);
    });

    it('is callable by the API role and not by PUBLIC, anon or a role with no grant', async () => {
      const role = `grant_probe_${run.replaceAll('-', '')}`;
      await plain.$executeRawUnsafe(`CREATE ROLE ${role} NOLOGIN`);
      try {
        await expect(
          plain.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
            return tx.$queryRaw`SELECT google_grant_in_use_elsewhere('x', 'x@example.invalid', 't')`;
          })
        ).rejects.toThrow(/permission denied/i);
        const grants = await plain.$queryRaw<Array<{ grantee: string }>>`
          SELECT grantee FROM information_schema.routine_privileges
          WHERE routine_name = 'google_grant_in_use_elsewhere' AND privilege_type = 'EXECUTE'`;
        const who = grants.map((g) => g.grantee);
        expect(who).toContain('postgres');
        for (const denied of ['PUBLIC', 'anon', 'authenticated']) expect(who).not.toContain(denied);
      } finally {
        await plain.$executeRawUnsafe(`DROP ROLE IF EXISTS ${role}`);
      }
    });
  });

  describe('googleGrantInUse on a real database', () => {
    const sub = (n: string) => `grant-${n}-${run}`;
    const addr = (n: string) => `grant-${n}-${run}@example.invalid`;
    const mailbox = async (
      n: string,
      over: Record<string, unknown>,
      scope: 'USER' | 'TENANT' = 'USER'
    ) => {
      let userId: string | null = null;
      if (scope === 'USER') {
        userId = `${tenantId}-mb-${++seq}`;
        await plain.user.create({
          data: { id: userId, tenantId, email: `${userId}@example.invalid` },
        });
      }
      const disconnected = over.status === 'DISCONNECTED';
      return plain.emailMailbox.create({
        data: {
          tenantId,
          scope,
          userId,
          kind: 'GMAIL',
          status: 'ACTIVE',
          fromAddress: addr(n),
          accountAddress: addr(n),
          refreshToken: disconnected ? null : encryptField(tokenOf(n), key),
          ...over,
        },
      });
    };
    const inUse = (n: string, over: Record<string, unknown> = {}) =>
      googleGrantInUse(plain, tenantId, {
        providerAccountId: sub(n),
        accountAddress: addr(n),
        ...over,
      });

    it('is false for an account nothing holds, and true for one held by another tenant', async () => {
      expect(await inUse('free')).toBe(false);
      await mailbox('elsewhere', { oauthAccountId: sub('elsewhere') }, 'TENANT').then((m) =>
        plain.emailMailbox.update({ where: { id: m.id }, data: { tenantId: otherTenantId } })
      );
      expect(await inUse('elsewhere')).toBe(true);
    });

    it('sees the company mailbox, and a mailbox in ERROR, by account id', async () => {
      await mailbox('company', { oauthAccountId: sub('company') }, 'TENANT');
      await mailbox('errored', { oauthAccountId: sub('errored'), status: 'ERROR' });
      expect(await inUse('company')).toBe(true);
      expect(await inUse('errored')).toBe(true);
    });

    it('sees a mailbox without an account id by address, in any letter case', async () => {
      await mailbox('noid', { oauthAccountId: null });
      expect(await inUse('noid')).toBe(true);
      expect(
        await googleGrantInUse(plain, tenantId, {
          providerAccountId: null,
          accountAddress: addr('noid').toUpperCase(),
        })
      ).toBe(true);
    });

    it('ignores a disconnected mailbox and another account with an id', async () => {
      await mailbox('gone', { oauthAccountId: sub('gone'), status: 'DISCONNECTED' });
      await mailbox('other', { oauthAccountId: 'someone-else', accountAddress: addr('gone') });
      expect(await inUse('gone')).toBe(false);
    });

    it('sees another live calendar credential, except the one excluded', async () => {
      const other = await addUser('peer', sub('peer'), addr('peer'));
      expect(await inUse('peer')).toBe(true);
      expect(await inUse('peer', { excludeConnectionId: other.credentialId })).toBe(false);
      await plain.providerConnection.update({
        where: { id: other.credentialId },
        data: { status: 'DISCONNECTED', refreshToken: null },
      });
      expect(await inUse('peer')).toBe(false);
    });

    it('does not revoke when the account cannot be told apart', async () => {
      expect(
        await googleGrantInUse(plain, tenantId, { providerAccountId: null, accountAddress: null })
      ).toBe(true);
    });
  });
});
