/**
 * #1627: one mailbox whose stored token cannot be decrypted (AES-GCM auth failure, e.g. after a key
 * change or a restored row) must not stop the mail, bounce and calendar ticks for every workspace.
 *
 * The failure is at the Prisma read: the sync claims a mailbox with a raw query (which decrypts
 * nothing), then reads the row through the encrypting client, and that read throws. These tests use
 * the real field-encryption extension on a real database, so the real error is the one raised:
 * - the tick does not throw;
 * - the healthy mailbox of another tenant still syncs in the same tick;
 * - the bad mailbox is marked ERROR / TOKEN_REVOKED (the status the reconnect card shows), is not
 *   claimed again, and its lease is cleared;
 * - one log line names the mailbox id and the error class only, never token text.
 *
 * Other integration files share the database, so each claim is narrowed to this file's mailboxes.
 * Skips cleanly when DATABASE_URL is not set.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { encryptField, fieldEncryptionExtension } from '../../packages/db/src/field-encryption';

const mocks = vi.hoisted(() => ({
  getOAuthAccess: vi.fn(),
  getOAuthAccessToken: vi.fn(),
  hasOAuthClient: vi.fn(),
  forgetAccessToken: vi.fn(),
}));
vi.mock('../../apps/api/src/modules/email/mailbox-transport', () => ({
  getOAuthAccess: mocks.getOAuthAccess,
  getOAuthAccessToken: mocks.getOAuthAccessToken,
  hasOAuthClient: mocks.hasOAuthClient,
  forgetAccessToken: mocks.forgetAccessToken,
  oauthClientEnvNames: () => ['EMAIL_OAUTH_MICROSOFT_CLIENT_ID'],
}));

import {
  runInboxSync,
  type InboxSyncDeps,
} from '../../apps/api/src/modules/email/outlook-inbox-sync';
import {
  runBounceScan,
  type BounceReaderDeps,
} from '../../apps/api/src/modules/email/bounce-reader';
import {
  runCalendarSync,
  type CalendarSyncDeps,
} from '../../apps/api/src/modules/calendar/google-calendar-sync';
import { FakeGoogle } from '../../apps/api/src/modules/calendar/__tests__/google-calendar-harness';
import { resetUndecryptableBreaker } from '../../apps/api/src/modules/email/mailbox-undecryptable';
import type { MailSyncReader } from '../../apps/api/src/modules/email/mail-sync-reader';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const MINUTE = 60_000;

describeDb('an undecryptable mailbox token (#1627)', () => {
  const run = randomUUID().slice(0, 8);
  const tenantBad = `undec-bad-${run}`;
  const tenantGood = `undec-good-${run}`;
  // Two keys built at runtime: the stored rows are sealed with the wrong one for the bad mailbox.
  const rightKey = randomBytes(32);
  const wrongKey = randomBytes(32);
  let plain: PrismaClient;
  let encrypted: PrismaClient;
  const ids: Record<string, string> = {};

  const allIds = () => Object.values(ids);

  /** The claim narrowed to this file's mailboxes; every other query goes to the encrypting client. */
  function narrowed(orderBy: string): PrismaClient {
    const claim = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.reduce(
        (acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ''),
        ''
      );
      if (!text.includes('email_mailboxes')) return encrypted.$queryRaw(strings, ...values);
      const out = text.replace(
        `ORDER BY ${orderBy}`,
        `AND id = ANY($${values.length + 1}::text[]) ORDER BY ${orderBy}`
      );
      if (out === text) throw new Error('the claim query changed: narrow it again here');
      return plain.$queryRawUnsafe(out, ...values, allIds());
    };
    return new Proxy(encrypted, {
      get(target, prop) {
        if (prop === '$queryRaw') return claim;
        if (prop === 'emailMailbox') {
          // The key probe lists other mailboxes: only this file's rows, like the claim.
          const model = Reflect.get(target, prop, target);
          return new Proxy(model, {
            get(m, method) {
              const fn = Reflect.get(m, method, m);
              if (method !== 'findMany') return typeof fn === 'function' ? fn.bind(m) : fn;
              return (args: { where?: Record<string, unknown> }) =>
                fn.call(m, {
                  ...args,
                  where: { AND: [args.where ?? {}, { id: { in: allIds() } }] },
                });
            },
          });
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  const addMailbox = async (
    key: string,
    tenantId: string,
    kind: 'MICROSOFT' | 'GMAIL',
    sealedWith: Buffer,
    extra: Record<string, unknown> = {}
  ) => {
    const userId = `${tenantId}-${key}`;
    await plain.user.create({
      data: { id: userId, tenantId, email: `${key}-${run}@example.invalid` },
    });
    ids[key] = (
      await plain.emailMailbox.create({
        data: {
          tenantId,
          scope: 'USER',
          userId,
          kind,
          status: 'ACTIVE',
          fromAddress: `${userId}@example.invalid`,
          accountAddress: `${userId}@example.invalid`,
          refreshToken: encryptField('placeholder-token', sealedWith),
          grantedScopes:
            kind === 'MICROSOFT' ? ['offline_access', 'Mail.Read'] : ['openid', CALENDAR_SCOPE],
          ...extra,
        },
      })
    ).id;
  };

  beforeAll(async () => {
    plain = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    encrypted = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DB_URL }),
    }).$extends(fieldEncryptionExtension({ key: rightKey })) as unknown as PrismaClient;
    for (const id of [tenantBad, tenantGood]) {
      await plain.tenant.create({ data: { id, name: id, slug: id } });
    }
    const cal = (n: string) => ({ oauthAccountId: `sub-${n}-${run}` });
    await addMailbox('inbox-bad', tenantBad, 'MICROSOFT', wrongKey);
    await addMailbox('inbox-good', tenantGood, 'MICROSOFT', rightKey);
    await addMailbox('bounce-bad', tenantBad, 'MICROSOFT', wrongKey);
    await addMailbox('bounce-good', tenantGood, 'MICROSOFT', rightKey);
    await addMailbox('cal-bad', tenantBad, 'GMAIL', wrongKey, cal('bad'));
    await addMailbox('cal-good', tenantGood, 'GMAIL', rightKey, cal('good'));
  });

  afterAll(async () => {
    const tenants = [tenantBad, tenantGood];
    await plain.emailMailbox.deleteMany({ where: { tenantId: { in: tenants } } });
    await plain.user.deleteMany({ where: { tenantId: { in: tenants } } });
    await plain.tenant.deleteMany({ where: { id: { in: tenants } } });
    await plain.$disconnect();
  });

  let errors: unknown[][];
  let warns: unknown[][];
  beforeEach(async () => {
    resetUndecryptableBreaker();
    errors = [];
    warns = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => void errors.push(a));
    vi.spyOn(console, 'warn').mockImplementation((...a) => void warns.push(a));
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    mocks.getOAuthAccess.mockReset();
    mocks.hasOAuthClient.mockReturnValue(true);
    mocks.getOAuthAccess.mockImplementation(
      async (_p: unknown, mailbox: { tokenVersion: number }) => ({
        accessToken: 'access',
        tokenVersion: mailbox.tokenVersion,
      })
    );
    // Each test starts from the same tokens: the bad rows sealed with the wrong key, the others right.
    for (const [key, id] of Object.entries(ids)) {
      await plain.emailMailbox.update({
        where: { id },
        data: {
          refreshToken: encryptField(
            'placeholder-token',
            key.endsWith('-bad') ? wrongKey : rightKey
          ),
          tokenVersion: 0,
        },
      });
    }
    await plain.emailMailbox.updateMany({
      where: { id: { in: allIds() } },
      data: {
        status: 'ACTIVE',
        lastErrorCode: null,
        nextSyncAt: null,
        syncLockedUntil: null,
        syncedAt: null,
        syncFailureCount: 0,
        nextScanAt: new Date(Date.now() - 5 * MINUTE),
        lockedUntil: null,
        failureCount: 0,
        calendarStatus: 'ACTIVE',
        calendarNextSyncAt: null,
        calendarLockedUntil: null,
        calendarSyncedAt: null,
      },
    });
  });

  /** Every log line this tick wrote, as one string. */
  const logged = () => JSON.stringify([...errors, ...warns]);

  async function expectMarkedForReconnect(key: string, lockColumn: string) {
    const row = (await plain.emailMailbox.findUniqueOrThrow({ where: { id: ids[key] } })) as Record<
      string,
      unknown
    >;
    expect(row.status).toBe('ERROR');
    expect(row.lastErrorCode).toBe('TOKEN_REVOKED');
    expect(row[lockColumn]).toBeNull();
  }

  function expectOneCleanLogLine(key: string) {
    const lines = [...errors, ...warns].filter((l) => JSON.stringify(l).includes(ids[key]));
    expect(lines).toHaveLength(1);
    const text = logged();
    expect(text).toContain(ids[key]);
    expect(text).not.toContain('placeholder-token');
    expect(text).not.toMatch(/v1:/);
  }

  it('inbox sync: the healthy mailbox still syncs, the bad one is marked for reconnect', async () => {
    const reads: string[] = [];
    const reader: MailSyncReader = {
      provider: 'MICROSOFT',
      canRead: (scopes) => scopes.includes('Mail.Read'),
      read: async ({ mailbox, folder }) => {
        reads.push(mailbox.id);
        return { messages: [], cursor: `delta-${folder}`, complete: true, expired: false };
      },
    };
    // The bounce rows share kind MICROSOFT: park them so this tick sees the two inbox rows only.
    await plain.emailMailbox.updateMany({
      where: {
        id: { in: [ids['bounce-bad'], ids['bounce-good'], ids['cal-bad'], ids['cal-good']] },
      },
      data: { nextSyncAt: new Date(Date.now() + 60 * MINUTE) },
    });
    const deps: InboxSyncDeps = {
      prisma: narrowed('"nextSyncAt"'),
      transports: {} as never,
      isRestricted: async () => false,
      now: () => new Date(),
      readers: { MICROSOFT: reader },
    };

    const report = await runInboxSync(deps);

    expect(report.mailboxesSynced).toBe(1);
    expect(new Set(reads)).toEqual(new Set([ids['inbox-good']]));
    await expectMarkedForReconnect('inbox-bad', 'syncLockedUntil');
    expectOneCleanLogLine('inbox-bad');
    const good = await plain.emailMailbox.findUniqueOrThrow({ where: { id: ids['inbox-good'] } });
    expect(good.status).toBe('ACTIVE');
    expect(good.syncedAt).not.toBeNull();
    // Marked, so the next tick does not claim it again.
    expect((await runInboxSync(deps)).failures).toBe(0);
    expect(new Set(reads)).toEqual(new Set([ids['inbox-good']]));
  });

  it('bounce scan: the healthy mailbox is still scanned, the bad one is marked for reconnect', async () => {
    const scanned: string[] = [];
    const deps: BounceReaderDeps = {
      prisma: narrowed('"nextScanAt"'),
      transports: {
        oauth: () => ({
          listDsnSince: async () => {
            scanned.push('scan');
            return { messages: [], resumeFrom: null };
          },
        }),
      } as never,
      notify: async () => {},
      now: () => new Date(),
    };
    await plain.emailMailbox.updateMany({
      where: { id: { in: [ids['inbox-bad'], ids['inbox-good'], ids['cal-bad'], ids['cal-good']] } },
      data: { nextScanAt: new Date(Date.now() + 60 * MINUTE) },
    });

    const report = await runBounceScan(deps);

    expect(report.mailboxesScanned).toBe(1);
    expect(scanned).toHaveLength(1);
    await expectMarkedForReconnect('bounce-bad', 'lockedUntil');
    expectOneCleanLogLine('bounce-bad');
    const good = await plain.emailMailbox.findUniqueOrThrow({ where: { id: ids['bounce-good'] } });
    expect(good.status).toBe('ACTIVE');
  });

  it('calendar sync: the healthy mailbox still syncs, the bad one is marked for reconnect', async () => {
    const google: Record<string, FakeGoogle> = {
      [ids['cal-bad']]: new FakeGoogle(),
      [ids['cal-good']]: new FakeGoogle(),
    };
    const deps: CalendarSyncDeps = {
      prisma: narrowed('"calendarNextSyncAt"'),
      transports: {} as never,
      now: () => new Date(),
      gatewayFor: (mailbox) => google[mailbox.id],
    };

    const report = await runCalendarSync(deps);

    expect(report.mailboxesSynced).toBe(1);
    const tokenFor = mocks.getOAuthAccess.mock.calls.map((c) => (c[1] as { id: string }).id);
    expect(new Set(tokenFor)).toEqual(new Set([ids['cal-good']]));
    await expectMarkedForReconnect('cal-bad', 'calendarLockedUntil');
    expectOneCleanLogLine('cal-bad');
    const good = await plain.emailMailbox.findUniqueOrThrow({ where: { id: ids['cal-good'] } });
    expect(good.status).toBe('ACTIVE');
    expect(good.calendarSyncedAt).not.toBeNull();
  });

  describe('a wrong or missing encryption key (every mailbox fails)', () => {
    const KEY_ERROR =
      'field encryption key cannot decrypt mailbox tokens: check PRISMA_FIELD_ENCRYPTION_KEY';

    it('marks no mailbox ERROR over several ticks and logs the key error once per tick at most', async () => {
      // The whole deployment now holds tokens this process's key cannot read.
      await plain.emailMailbox.updateMany({
        where: { id: { in: allIds() } },
        data: { refreshToken: encryptField('placeholder-token', wrongKey) },
      });
      const reader: MailSyncReader = {
        provider: 'MICROSOFT',
        canRead: (scopes) => scopes.includes('Mail.Read'),
        read: async ({ folder }) => ({
          messages: [],
          cursor: folder,
          complete: true,
          expired: false,
        }),
      };
      const deps: InboxSyncDeps = {
        prisma: narrowed('"nextSyncAt"'),
        transports: {} as never,
        isRestricted: async () => false,
        now: () => new Date(),
        readers: { MICROSOFT: reader },
      };

      const start = Date.now();
      vi.useFakeTimers({ toFake: ['Date'] });
      for (let tick = 0; tick < 4; tick++) {
        // Each tick finds every mailbox due and unlocked again (the leases of a real tick run out).
        await plain.emailMailbox.updateMany({
          where: { id: { in: allIds() } },
          data: { nextSyncAt: null, syncLockedUntil: null },
        });
        errors.length = 0;
        // Real ticks are a minute apart; only the clock is faked.
        vi.setSystemTime(start + tick * 60_000);
        await expect(runInboxSync(deps)).resolves.toBeDefined();
        const keyLines = errors.filter((l) => String(l[0]).includes(KEY_ERROR));
        expect(keyLines.length).toBeLessThanOrEqual(1);
        expect(keyLines).toHaveLength(1);
      }

      vi.useRealTimers();
      const rows = await plain.emailMailbox.findMany({ where: { id: { in: allIds() } } });
      expect(rows.map((r) => r.status)).toEqual(allIds().map(() => 'ACTIVE'));
      expect(rows.map((r) => r.lastErrorCode)).toEqual(allIds().map(() => null));
      expect(JSON.stringify(errors)).not.toContain('placeholder-token');
    });

    it('does not mark anything when the only candidates are plaintext under a wrong key', async () => {
      // One row sealed with another key, every other row plaintext (backfill-era): plaintext reads
      // fine with any key, so it proves nothing about the key.
      await plain.emailMailbox.updateMany({
        where: { id: { in: allIds() } },
        data: { refreshToken: 'plaintext-token', nextSyncAt: new Date(Date.now() + 60 * MINUTE) },
      });
      await plain.emailMailbox.update({
        where: { id: ids['inbox-bad'] },
        data: { refreshToken: encryptField('placeholder-token', wrongKey), nextSyncAt: null },
      });
      const deps: InboxSyncDeps = {
        prisma: narrowed('"nextSyncAt"'),
        transports: {} as never,
        isRestricted: async () => false,
        now: () => new Date(),
        readers: { MICROSOFT: { provider: 'MICROSOFT', canRead: () => true, read: vi.fn() } },
      };

      await expect(runInboxSync(deps)).resolves.toBeDefined();

      const row = await plain.emailMailbox.findUniqueOrThrow({ where: { id: ids['inbox-bad'] } });
      expect(row.status).toBe('ACTIVE');
      expect(errors.some((l) => String(l[0]).includes(KEY_ERROR))).toBe(true);
    });
  });

  describe('a disconnect that lands after the failed read', () => {
    it('stays DISCONNECTED: the failure is not written over it', async () => {
      const bad = ids['inbox-bad'];
      const reader: MailSyncReader = {
        provider: 'MICROSOFT',
        canRead: () => true,
        read: async ({ folder }) => ({
          messages: [],
          cursor: folder,
          complete: true,
          expired: false,
        }),
      };
      const base = narrowed('"nextSyncAt"');
      // The disconnect (status, credentials, tokenVersion) lands right after the bad read throws.
      const prisma = new Proxy(base, {
        get(target, prop) {
          if (prop !== 'emailMailbox') return Reflect.get(target, prop, target);
          const model = Reflect.get(target, prop, target);
          return new Proxy(model, {
            get(m, method) {
              const fn = Reflect.get(m, method, m);
              if (method !== 'findFirst') return typeof fn === 'function' ? fn.bind(m) : fn;
              return async (args: { where: { id: string } }) => {
                try {
                  return await fn.call(m, args);
                } catch (error) {
                  if (args.where.id === bad) {
                    await plain.emailMailbox.update({
                      where: { id: bad },
                      data: {
                        status: 'DISCONNECTED',
                        refreshToken: null,
                        tokenVersion: { increment: 1 },
                      },
                    });
                  }
                  throw error;
                }
              };
            },
          });
        },
      }) as PrismaClient;
      await plain.emailMailbox.updateMany({
        where: { id: { in: allIds().filter((id) => id !== bad) } },
        data: { nextSyncAt: new Date(Date.now() + 60 * MINUTE) },
      });

      await runInboxSync({
        prisma,
        transports: {} as never,
        isRestricted: async () => false,
        now: () => new Date(),
        readers: { MICROSOFT: reader },
      });

      const row = await plain.emailMailbox.findUniqueOrThrow({ where: { id: bad } });
      expect(row.status).toBe('DISCONNECTED');
      expect(row.lastErrorCode).toBeNull();
    });
  });
});
