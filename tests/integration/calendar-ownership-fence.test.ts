/**
 * INT-02 / INT-03, review round 8: one ownership number for the whole family of races between the
 * calendar sync worker and connect, reconnect, disconnect and account switch. Every test here makes a
 * real interleaving on a real database: a hook runs between the read and the write the finding names.
 *
 * - HIGH reactivated-credential-excluded-from-revoke: a reconnect lands between a disconnect's commit
 *   and its Google grant cleanup; the grant must survive.
 * - HIGH sync-effects-outlive-lease: a disconnect or an account switch lands while a Google page, a
 *   create or a patch is in flight; nothing of the old round is written afterwards.
 * - MEDIUM concurrent-account-switch-orphans-credential: two switches to different accounts at once.
 * - MEDIUM unfenced-calendar-cursor-reset: the account-switch cursor reset of a stale worker.
 * - MEDIUM disconnect-reads-new-credential-version: a same-account reconnect between disconnect's reads.
 * - MEDIUM undecryptable-token-blocks-calendar-recovery: reconnect and disconnect without decrypting.
 * - MEDIUM undecryptable-token-reported-active: the status line must not say ON.
 * - LOW stale-sync-timestamp-after-account-switch.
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
const HOUR = 3_600_000;

/**
 * A create that is rate limited once: during the wait before the retry `duringWait` runs, and the retry
 * asks the guard first, as the production adapter does before every HTTP attempt.
 */
class RetryingGoogle extends FakeGoogle {
  duringWait?: () => Promise<void>;

  async createEvent(...args: Parameters<FakeGoogle['createEvent']>) {
    const wait = this.duringWait;
    this.duringWait = undefined;
    const guard = (args[3] as { guard?: () => Promise<boolean> } | undefined)?.guard;
    if (wait) {
      await wait();
      if (guard && !(await guard())) {
        // What the production adapter answers when its guard said no before an attempt.
        return {
          isFailure: true,
          isSuccess: false,
          error: Object.assign(new Error('abandoned'), { code: 'CALENDAR_WRITE_ABANDONED' }),
        } as never;
      }
    }
    return super.createEvent(...args);
  }
}

class HookedGoogle extends FakeGoogle {
  beforeFetch?: () => Promise<void>;
  beforeCreate?: () => Promise<void>;
  beforePatch?: () => Promise<void>;

  async fetchChanges(...args: Parameters<FakeGoogle['fetchChanges']>) {
    const hook = this.beforeFetch;
    this.beforeFetch = undefined;
    await hook?.();
    return super.fetchChanges(...args);
  }

  async createEvent(...args: Parameters<FakeGoogle['createEvent']>) {
    const hook = this.beforeCreate;
    this.beforeCreate = undefined;
    const result = await super.createEvent(...args);
    await hook?.();
    return result;
  }

  async patchEvent(...args: Parameters<FakeGoogle['patchEvent']>) {
    const hook = this.beforePatch;
    this.beforePatch = undefined;
    const result = await super.patchEvent(...args);
    await hook?.();
    return result;
  }
}

describeDb(
  'calendar ownership: one generation number fences the sync and the connect flows',
  () => {
    const run = randomUUID().slice(0, 8);
    const tenantId = `calown-${run}`;
    const key = randomBytes(32);
    const tokenOf = (name: string) => ['plain', name, run].join('-');
    let plain: PrismaClient;
    let encrypted: PrismaClient;
    let seq = 0;

    const future = (hours: number) => new Date(Date.now() + hours * HOUR);

    /** A Google client for one account: connect hands out `token`, the sync refreshes with it. */
    function googleFor(sub: string, address: string, token: string) {
      return {
        clientId: 'client-id-placeholder',
        refresh: vi.fn(async (stored: string) => ({
          accessToken: 'access',
          refreshToken: stored,
          expiresAt: new Date(Date.now() + 3_600_000),
          scopes: ['openid', CALENDAR_SCOPE],
        })),
        revoke: vi.fn(async () => undefined),
        authorizationUrl: vi.fn(),
        exchangeCode: vi.fn(async () => ({
          accessToken: 'at',
          refreshToken: token,
          expiresAt: new Date(Date.now() + 3_600_000),
          scopes: ['openid', CALENDAR_SCOPE],
        })),
        accountAddress: vi.fn(async () => address),
        accountSubject: vi.fn(async () => sub),
      };
    }
    type GoogleClient = ReturnType<typeof googleFor>;

    const transportsOf = (google: GoogleClient, onOauth?: () => void) => ({
      smtp: {} as never,
      imap: {} as never,
      oauth: () => {
        onOauth?.();
        return google;
      },
      zoho: null,
      oauthConfigured: { GMAIL: true, MICROSOFT: false, ZOHO: false },
    });

    const ctxFor = (
      userId: string,
      google: GoogleClient,
      db: unknown = encrypted,
      onOauth?: () => void
    ) =>
      ({
        prisma: db,
        prismaWithTenant: db,
        tenant: {
          tenantId,
          tenantType: 'user',
          userId,
          role: 'USER',
          canAccessAllTenantData: false,
        },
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
        adapters: { mailboxTransports: transportsOf(google, onOauth) },
      }) as never;

    /** A user with a calendar connection whose credential is sealed with the test key. */
    async function addUser(name: string, sub: string, address: string) {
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
      return {
        userId,
        sub,
        address,
        credentialId: credential.id,
        calendarId: calendar.id,
        token: tokenOf(name),
      };
    }
    type Mine = Awaited<ReturnType<typeof addUser>>;

    /** Runs the calendar connect's completion for `userId` with a freshly stored OAuth state. */
    async function complete(userId: string, google: GoogleClient, db: unknown = encrypted) {
      const state = 'cal_' + randomBytes(32).toString('base64url');
      await encrypted.calendarOAuthState.create({
        data: {
          tenantId,
          userId,
          provider: 'GOOGLE',
          stateHash: createHash('sha256').update(state).digest('hex'),
          codeVerifier: 'v'.repeat(43),
          expiresAt: new Date(Date.now() + 600_000),
        },
      });
      return calendarConnectionRouter
        .createCaller(ctxFor(userId, google, db))
        .oauthComplete({ provider: 'GOOGLE', code: 'c'.repeat(20), state });
    }

    const generationOf = async (calendarId: string) =>
      (
        await plain.$queryRaw<Array<{ generation: number }>>`
        SELECT generation FROM calendar_connections WHERE id = ${calendarId}`
      )[0]?.generation;

    const calendarOf = (id: string) =>
      plain.calendarConnection.findUniqueOrThrow({ where: { id } });

    /** A prisma client for the sync: the claim is narrowed to one connection, optionally with a hook. */
    function syncDb(calendarId: string, beforeCursorWrite?: () => Promise<void>) {
      let armed = beforeCursorWrite;
      // One round: the connection a switch or a reconnect frees is due at once, and the new owner's round
      // is not what these tests look at.
      let claimed = false;
      const fire = async () => {
        const hook = armed;
        armed = undefined;
        await hook?.();
      };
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
        if (claimed) return [];
        claimed = true;
        return plain.$queryRawUnsafe(narrowed, ...values, calendarId);
      };
      return new Proxy(encrypted, {
        get(target, prop) {
          if (prop === '$queryRaw') return claim;
          if (prop === '$transaction') {
            return async (...args: unknown[]) => {
              await fire();
              return (target.$transaction as any)(...args);
            };
          }
          if (prop === 'calendarConnection') {
            const model = Reflect.get(target, prop, target) as any;
            return new Proxy(model, {
              get(m, method) {
                const fn = Reflect.get(m, method, m);
                if (method !== 'updateMany' || typeof fn !== 'function') return fn;
                return async (...args: unknown[]) => {
                  await fire();
                  return fn.apply(m, args);
                };
              },
            });
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }

    async function syncRound(
      mine: Mine,
      gateway: FakeGoogle,
      google: GoogleClient,
      beforeCursorWrite?: () => Promise<void>
    ) {
      await plain.calendarConnection.update({
        where: { id: mine.calendarId },
        data: { nextSyncAt: null, lockedUntil: null },
      });
      gateway.now = new Date();
      __resetAccessTokenCache();
      return runCalendarSync({
        prisma: syncDb(mine.calendarId, beforeCursorWrite),
        transports: transportsOf(google) as never,
        now: () => new Date(),
        gatewayFor: () => gateway,
      });
    }

    const appointmentsOf = (userId: string) =>
      plain.appointment.findMany({ where: { tenantId, organizerId: userId } });

    beforeAll(async () => {
      vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', key.toString('base64'));
      plain = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
      encrypted = new PrismaClient({
        adapter: new PrismaPg({ connectionString: DB_URL }),
      }).$extends(fieldEncryptionExtension({ key })) as unknown as PrismaClient;
      await plain.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
    });

    afterAll(async () => {
      await plain.calendarOAuthState.deleteMany({ where: { tenantId } });
      await plain.calendarEventLink.deleteMany({ where: { tenantId } });
      await plain.appointment.deleteMany({ where: { tenantId } });
      await plain.calendarConnection.deleteMany({ where: { tenantId } });
      await plain.providerConnection.deleteMany({ where: { tenantId } });
      await plain.user.deleteMany({ where: { tenantId } });
      await plain.tenant.deleteMany({ where: { id: tenantId } });
      await plain.$disconnect();
      vi.unstubAllEnvs();
    });

    beforeEach(() => {
      __resetAccessTokenCache();
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    it('every connect, reconnect, switch and disconnect moves the generation on', async () => {
      const mine = await addUser('gen', `sub-gen-${run}`, `gen-${run}@example.invalid`);
      const first = (await generationOf(mine.calendarId)) as number;
      expect(first).toBe(0);

      await complete(mine.userId, googleFor(mine.sub, mine.address, tokenOf('gen-again')));
      const reconnected = (await generationOf(mine.calendarId)) as number;
      expect(reconnected).toBeGreaterThan(first);

      await complete(
        mine.userId,
        googleFor(`sub-gen-b-${run}`, `gen-b-${run}@example.invalid`, tokenOf('gen-b'))
      );
      const switched = (await generationOf(mine.calendarId)) as number;
      expect(switched).toBeGreaterThan(reconnected);

      await calendarConnectionRouter
        .createCaller(ctxFor(mine.userId, googleFor(mine.sub, mine.address, mine.token)))
        .disconnect();
      expect(((await generationOf(mine.calendarId)) as number) > switched).toBe(true);
    });

    describe('HIGH reactivated-credential-excluded-from-revoke', () => {
      it('a reconnect of the same account between the disconnect and its cleanup keeps the grant', async () => {
        const mine = await addUser('rev', `sub-rev-${run}`, `rev-${run}@example.invalid`);
        const google = googleFor(mine.sub, mine.address, tokenOf('rev-new'));
        // Right after the disconnect's transaction commits (before its cleanup looks for other holders of
        // the grant) the user connects the same account again: the credential row is reused and is active.
        let armed = true;
        const hooked = new Proxy(encrypted, {
          get(target, prop) {
            if (prop === '$transaction') {
              return async (...args: unknown[]) => {
                const result = await (target.$transaction as any)(...args);
                if (armed) {
                  armed = false;
                  await complete(mine.userId, google);
                }
                return result;
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });

        await calendarConnectionRouter
          .createCaller(ctxFor(mine.userId, google, hooked))
          .disconnect();

        const calendar = await calendarOf(mine.calendarId);
        expect(calendar.status).toBe('ACTIVE');
        const credential = await plain.providerConnection.findUniqueOrThrow({
          where: { id: calendar.connectionId },
        });
        expect(credential.status).toBe('ACTIVE');
        // Whichever order the two finished in, the grant of a connected calendar is never given back.
        expect(google.revoke).not.toHaveBeenCalled();
      });
    });

    describe('HIGH sync-effects-outlive-lease', () => {
      it('a disconnect while a Google page is in flight imports nothing', async () => {
        const mine = await addUser('lease-d', `sub-ld-${run}`, `ld-${run}@example.invalid`);
        const google = googleFor(mine.sub, mine.address, mine.token);
        const gateway = new HookedGoogle();
        gateway.put('evt-d', { title: 'Lunch', start: future(30), end: future(31) });
        gateway.beforeFetch = async () => {
          await calendarConnectionRouter.createCaller(ctxFor(mine.userId, google)).disconnect();
        };

        await syncRound(mine, gateway, google);

        expect(await appointmentsOf(mine.userId)).toHaveLength(0);
        expect(
          await plain.calendarEventLink.count({ where: { calendarConnectionId: mine.calendarId } })
        ).toBe(0);
        const calendar = await calendarOf(mine.calendarId);
        expect(calendar.status).toBe('DISCONNECTED');
        expect(calendar.syncToken).toBeNull();
      });

      it('an account switch while a Google page is in flight imports nothing for the old account', async () => {
        const mine = await addUser('lease-s', `sub-ls-${run}`, `ls-${run}@example.invalid`);
        const google = googleFor(mine.sub, mine.address, mine.token);
        const other = googleFor(
          `sub-ls2-${run}`,
          `ls2-${run}@example.invalid`,
          tokenOf('lease-s2')
        );
        const gateway = new HookedGoogle();
        gateway.put('evt-s', { title: 'Lunch', start: future(30), end: future(31) });
        gateway.beforeFetch = async () => {
          await complete(mine.userId, other);
        };

        await syncRound(mine, gateway, google);

        expect(await appointmentsOf(mine.userId)).toHaveLength(0);
        expect(
          await plain.calendarEventLink.count({ where: { calendarConnectionId: mine.calendarId } })
        ).toBe(0);
      });

      it('no event is created in Google once the connection was disconnected during the pull', async () => {
        const mine = await addUser('lease-c', `sub-lc-${run}`, `lc-${run}@example.invalid`);
        const google = googleFor(mine.sub, mine.address, mine.token);
        const gateway = new HookedGoogle();
        await plain.appointment.create({
          data: {
            tenantId,
            organizerId: mine.userId,
            title: 'Site visit',
            startTime: future(30),
            endTime: future(31),
          },
        });
        gateway.beforeFetch = async () => {
          await calendarConnectionRouter.createCaller(ctxFor(mine.userId, google)).disconnect();
        };

        await syncRound(mine, gateway, google);

        expect(gateway.log.filter((l) => l.startsWith('createEvent'))).toEqual([]);
        expect(
          await plain.calendarEventLink.count({ where: { calendarConnectionId: mine.calendarId } })
        ).toBe(0);
      });

      it('the answer of a create that was in flight during a disconnect is not written to the link', async () => {
        const mine = await addUser('lease-r', `sub-lr-${run}`, `lr-${run}@example.invalid`);
        const google = googleFor(mine.sub, mine.address, mine.token);
        const gateway = new HookedGoogle();
        await plain.appointment.create({
          data: {
            tenantId,
            organizerId: mine.userId,
            title: 'Site visit',
            startTime: future(30),
            endTime: future(31),
          },
        });
        gateway.beforeCreate = async () => {
          await calendarConnectionRouter.createCaller(ctxFor(mine.userId, google)).disconnect();
        };

        await syncRound(mine, gateway, google);

        const links = await plain.calendarEventLink.findMany({
          where: { calendarConnectionId: mine.calendarId },
        });
        // Google has the event, but nothing of the old round's answer was kept: the link never settled.
        for (const link of links) {
          expect(link.pending).toBe(true);
          expect(link.etag).toBeNull();
        }
        const calendar = await calendarOf(mine.calendarId);
        expect(calendar.status).toBe('DISCONNECTED');
        expect(calendar.syncedAt).toBeNull();
      });

      it('the response of a patch that was in flight during a reconnect does not overwrite the link', async () => {
        const mine = await addUser('lease-p', `sub-lp-${run}`, `lp-${run}@example.invalid`);
        const google = googleFor(mine.sub, mine.address, mine.token);
        const gateway = new HookedGoogle();
        const appointment = await plain.appointment.create({
          data: {
            tenantId,
            organizerId: mine.userId,
            title: 'Site visit',
            startTime: future(30),
            endTime: future(31),
          },
        });
        // Round one makes the event and settles the link.
        await syncRound(mine, gateway, google);
        const settled = await plain.calendarEventLink.findFirstOrThrow({
          where: { appointmentId: appointment.id },
        });
        expect(settled.pending).toBe(false);
        // An edit in Aurora, then a round whose patch is answered after the user reconnected.
        await plain.appointment.update({
          where: { id: appointment.id },
          data: { title: 'Site visit, moved' },
        });
        gateway.beforePatch = async () => {
          await complete(mine.userId, googleFor(mine.sub, mine.address, tokenOf('lease-p2')));
        };

        await syncRound(mine, gateway, google);

        const after = await plain.calendarEventLink.findFirstOrThrow({
          where: { appointmentId: appointment.id },
        });
        expect(after.etag).toBe(settled.etag);
        expect(after.localSyncedAt?.getTime()).toBe(settled.localSyncedAt?.getTime());
      });
    });

    describe('MEDIUM unfenced-calendar-cursor-reset', () => {
      it('a worker that lost the connection cannot overwrite the cursor of the one that has it', async () => {
        const mine = await addUser('cursor', `sub-cur-${run}`, `cur-${run}@example.invalid`);
        const horizon = new Date().toISOString();
        // The saved state belongs to a previous account: the round starts over for the current one.
        await plain.calendarConnection.update({
          where: { id: mine.calendarId },
          data: {
            syncToken: `resume:${JSON.stringify({ t: 'tok-1', h: horizon, k: 'sub:previous' })}`,
          },
        });
        const google = googleFor(mine.sub, mine.address, mine.token);
        const gateway = new HookedGoogle();
        const newer = `resume:${JSON.stringify({ t: 'tok-9', h: horizon, k: 'sub:newer' })}`;

        // Just before the stale worker writes its reset, the user switches account and the new account's
        // worker finishes a round.
        await syncRound(mine, gateway, google, async () => {
          await complete(
            mine.userId,
            googleFor(`sub-cur2-${run}`, `cur2-${run}@example.invalid`, tokenOf('cursor2'))
          );
          await plain.calendarConnection.update({
            where: { id: mine.calendarId },
            data: { syncToken: newer },
          });
        });

        expect((await calendarOf(mine.calendarId)).syncToken).toBe(newer);
      });
    });

    describe('MEDIUM concurrent-account-switch-orphans-credential', () => {
      it('two switches to different accounts at once leave exactly one live credential', async () => {
        const mine = await addUser('race', `sub-race-${run}`, `race-${run}@example.invalid`);
        // Both transactions have read the calendar row before either writes (a barrier at the same-account
        // lookup, which follows that read). When one is made to wait, the barrier gives up and goes on.
        let arrived = 0;
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const waitForPeer = async () => {
          arrived += 1;
          if (arrived >= 2) release();
          await Promise.race([gate, new Promise((r) => setTimeout(r, 600))]);
          release();
        };
        const racing = new Proxy(encrypted, {
          get(target, prop) {
            if (prop === '$transaction') {
              return (fn: (tx: unknown) => Promise<unknown>, options?: unknown) =>
                (target.$transaction as any)(
                  (tx: any) =>
                    fn(
                      new Proxy(tx, {
                        get(t, p) {
                          if (p !== 'providerConnection') {
                            const v = Reflect.get(t, p, t);
                            return typeof v === 'function' ? v.bind(t) : v;
                          }
                          const model = Reflect.get(t, p, t) as any;
                          return new Proxy(model, {
                            get(m, method) {
                              const f = Reflect.get(m, method, m);
                              if (method !== 'findFirst') return f;
                              return async (args: any) => {
                                if (args?.where?.providerAccountId) await waitForPeer();
                                return f.call(m, args);
                              };
                            },
                          });
                        },
                      })
                    ),
                  options
                );
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const toB = googleFor(
          `sub-race-b-${run}`,
          `race-b-${run}@example.invalid`,
          tokenOf('race-b')
        );
        const toC = googleFor(
          `sub-race-c-${run}`,
          `race-c-${run}@example.invalid`,
          tokenOf('race-c')
        );

        await Promise.allSettled([
          complete(mine.userId, toB, racing),
          complete(mine.userId, toC, racing),
        ]);

        const calendar = await calendarOf(mine.calendarId);
        const live = await plain.providerConnection.findMany({
          where: {
            tenantId,
            userId: mine.userId,
            provider: 'GOOGLE',
            status: { not: 'DISCONNECTED' },
          },
        });
        expect(live.map((c) => c.id)).toEqual([calendar.connectionId]);
      });
    });

    describe('MEDIUM disconnect-reads-new-credential-version', () => {
      it('a same-account reconnect between the two reads is not disconnected', async () => {
        const mine = await addUser('dread', `sub-dr-${run}`, `dr-${run}@example.invalid`);
        const google = googleFor(mine.sub, mine.address, tokenOf('dread-new'));
        let armed = true;
        const hooked = new Proxy(encrypted, {
          get(target, prop) {
            if (prop === 'calendarConnection') {
              const model = Reflect.get(target, prop, target) as any;
              return new Proxy(model, {
                get(m, method) {
                  const fn = Reflect.get(m, method, m);
                  if (method !== 'findFirst') return fn;
                  return async (...args: unknown[]) => {
                    const row = await fn.apply(m, args);
                    if (armed) {
                      armed = false;
                      await complete(mine.userId, google);
                    }
                    return row;
                  };
                },
              });
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });

        await expect(
          calendarConnectionRouter.createCaller(ctxFor(mine.userId, google, hooked)).disconnect()
        ).rejects.toMatchObject({ code: 'CONFLICT' });

        const calendar = await calendarOf(mine.calendarId);
        expect(calendar.status).toBe('ACTIVE');
        const credential = await encrypted.providerConnection.findFirstOrThrow({
          where: { id: calendar.connectionId },
        });
        expect(credential.status).toBe('ACTIVE');
        expect(credential.refreshToken).toBe(tokenOf('dread-new'));
      });
    });

    describe('an undecryptable stored token', () => {
      /** Sealed with another key, as after a key change or a restored row. */
      async function broken(name: string) {
        const mine = await addUser(name, `sub-${name}-${run}`, `${name}-${run}@example.invalid`);
        await plain.providerConnection.update({
          where: { id: mine.credentialId },
          data: { refreshToken: encryptField(mine.token, randomBytes(32)) },
        });
        return mine;
      }

      it('MEDIUM undecryptable-token-blocks-calendar-recovery: reconnecting the same account replaces it', async () => {
        const mine = await broken('undec-same');
        const fresh = tokenOf('undec-same-new');
        const google = googleFor(mine.sub, mine.address, fresh);

        const overview = await complete(mine.userId, google);

        expect(overview.connection.state).toBe('ON');
        const credential = await encrypted.providerConnection.findFirstOrThrow({
          where: { id: mine.credentialId },
        });
        expect(credential.refreshToken).toBe(fresh);
        // The old token could not be read, so there was nothing to give back.
        expect(google.revoke).not.toHaveBeenCalled();
      });

      it('MEDIUM undecryptable-token-blocks-calendar-recovery: switching accounts retires it', async () => {
        const mine = await broken('undec-move');
        const google = googleFor(`sub-um2-${run}`, `um2-${run}@example.invalid`, tokenOf('um2'));

        const overview = await complete(mine.userId, google);

        expect(overview.connection.state).toBe('ON');
        const old = await plain.providerConnection.findUniqueOrThrow({
          where: { id: mine.credentialId },
        });
        expect(old).toMatchObject({ status: 'DISCONNECTED', refreshToken: null });
      });

      it('MEDIUM undecryptable-token-blocks-calendar-recovery: disconnect deletes it without decrypting', async () => {
        const mine = await broken('undec-disc');
        const google = googleFor(mine.sub, mine.address, mine.token);

        await calendarConnectionRouter.createCaller(ctxFor(mine.userId, google)).disconnect();

        const credential = await plain.providerConnection.findUniqueOrThrow({
          where: { id: mine.credentialId },
        });
        expect(credential).toMatchObject({ status: 'DISCONNECTED', refreshToken: null });
        expect((await calendarOf(mine.calendarId)).status).toBe('DISCONNECTED');
        expect(google.revoke).not.toHaveBeenCalled();
        const logged = JSON.stringify([
          ...(console.warn as any).mock.calls,
          ...(console.error as any).mock.calls,
        ]);
        expect(logged).toContain(mine.credentialId);
        expect(logged).not.toContain(mine.token);
      });

      it('MEDIUM undecryptable-token-reported-active: the status line does not say ON, and heals with the key', async () => {
        const mine = await broken('undec-status');
        const google = googleFor(mine.sub, mine.address, mine.token);
        const caller = () => calendarConnectionRouter.createCaller(ctxFor(mine.userId, google));
        expect((await caller().getMine()).connection.state).toBe('ON');

        const report = await syncRound(mine, new HookedGoogle(), google);

        expect(report.failures).toBe(1);
        expect(report.mailboxesSynced).toBe(0);
        const row = await calendarOf(mine.calendarId);
        expect(row.status).toBe('ACTIVE');
        expect(row.failureCount).toBe(1);
        expect((await caller().getMine()).connection.state).toBe('NEEDS_RECONNECT');

        // The key is fixed (the stored token reads again): the next round syncs and the line is ON.
        await plain.providerConnection.update({
          where: { id: mine.credentialId },
          data: { refreshToken: encryptField(mine.token, key) },
        });
        const again = await syncRound(mine, new HookedGoogle(), google);
        expect(again.mailboxesSynced).toBe(1);
        expect((await caller().getMine()).connection.state).toBe('ON');
      });
    });

    describe('LOW stale-sync-timestamp-after-account-switch', () => {
      it('a new account starts without the old one last-sync time; the same account keeps it', async () => {
        const mine = await addUser('stamp', `sub-st-${run}`, `st-${run}@example.invalid`);
        const syncedAt = new Date(Date.now() - 600_000);
        await plain.calendarConnection.update({
          where: { id: mine.calendarId },
          data: { syncedAt },
        });

        await complete(mine.userId, googleFor(mine.sub, mine.address, tokenOf('stamp-same')));
        expect((await calendarOf(mine.calendarId)).syncedAt?.getTime()).toBe(syncedAt.getTime());

        await complete(
          mine.userId,
          googleFor(`sub-st2-${run}`, `st2-${run}@example.invalid`, tokenOf('stamp-new'))
        );
        expect((await calendarOf(mine.calendarId)).syncedAt).toBeNull();
      });
    });
    describe('round 9', () => {
      it('HIGH lease-reclaim-keeps-generation: a worker that lost its expired lease to another worker writes nothing', async () => {
        const mine = await addUser('reclaim', `sub-rc-${run}`, `rc-${run}@example.invalid`);
        const google = googleFor(mine.sub, mine.address, mine.token);
        const slow = new HookedGoogle();
        slow.put('evt-slow-only', {
          title: 'Only the slow worker saw this',
          start: future(30),
          end: future(31),
        });
        const fast = new FakeGoogle();
        fast.now = new Date();
        let fastReport: Awaited<ReturnType<typeof runCalendarSync>> | undefined;
        const before = (await generationOf(mine.calendarId)) as number;
        // While the first worker waits for Google, its lease runs out and a second worker takes the
        // connection over (no connect, no disconnect: only the lease changed hands) and finishes.
        slow.beforeFetch = async () => {
          await plain.calendarConnection.update({
            where: { id: mine.calendarId },
            data: { lockedUntil: new Date(Date.now() - 1000), nextSyncAt: null },
          });
          fastReport = await runCalendarSync({
            prisma: syncDb(mine.calendarId),
            transports: transportsOf(google) as never,
            now: () => new Date(),
            gatewayFor: () => fast,
          });
        };

        const slowReport = await syncRound(mine, slow, google);

        expect(fastReport?.mailboxesSynced).toBe(1);
        expect((await generationOf(mine.calendarId)) as number).toBeGreaterThan(before);
        // The first worker's page is applied by nobody: it no longer owns the connection.
        expect(await appointmentsOf(mine.userId)).toHaveLength(0);
        expect(slowReport.imported).toBe(0);
        expect(slowReport.mailboxesSynced).toBe(0);
      });

      it('LOW lost-sync-claim-counted-as-success: an empty page and a lost connection is not a synced mailbox', async () => {
        const mine = await addUser('lostclaim', `sub-lcl-${run}`, `lcl-${run}@example.invalid`);
        const google = googleFor(mine.sub, mine.address, mine.token);
        const gateway = new HookedGoogle();
        gateway.beforeFetch = async () => {
          await calendarConnectionRouter.createCaller(ctxFor(mine.userId, google)).disconnect();
        };

        const report = await syncRound(mine, gateway, google);

        expect(report.mailboxesSynced).toBe(0);
        expect(report.failures).toBe(0);
      });

      it('MEDIUM google-write-retry-after-disconnect: a create that is retried after a disconnect is never sent', async () => {
        const mine = await addUser('retry', `sub-rt-${run}`, `rt-${run}@example.invalid`);
        const google = googleFor(mine.sub, mine.address, mine.token);
        const gateway = new RetryingGoogle();
        await plain.appointment.create({
          data: {
            tenantId,
            organizerId: mine.userId,
            title: 'Site visit',
            startTime: future(30),
            endTime: future(31),
          },
        });
        // The first attempt was rate limited; during the wait before the retry the user disconnects.
        gateway.duringWait = async () => {
          await calendarConnectionRouter.createCaller(ctxFor(mine.userId, google)).disconnect();
        };

        const report = await syncRound(mine, gateway, google);

        expect(gateway.events.size).toBe(0);
        expect(report.failures).toBe(0);
        expect((await calendarOf(mine.calendarId)).status).toBe('DISCONNECTED');
      });

      it('MEDIUM oauth-token-issued-before-revoke-lock: a token Google no longer accepts is not stored, the connection is untouched', async () => {
        const mine = await addUser('revoked', `sub-rv-${run}`, `rv-${run}@example.invalid`);
        const generation = (await generationOf(mine.calendarId)) as number;
        const google = googleFor(mine.sub, mine.address, tokenOf('revoked-new'));
        // A disconnect of this account revoked the grant after this connect exchanged its code.
        google.refresh.mockRejectedValue(new Error('invalid_grant'));

        await expect(complete(mine.userId, google)).rejects.toThrow(/AUTH_FAILED/);

        expect((await generationOf(mine.calendarId)) as number).toBe(generation);
        const credential = await plain.providerConnection.findUniqueOrThrow({
          where: { id: mine.credentialId },
        });
        expect(credential.tokenVersion).toBe(0);
        expect(
          await plain.providerConnection.count({ where: { tenantId, userId: mine.userId } })
        ).toBe(1);
      });
    });
  }
);
