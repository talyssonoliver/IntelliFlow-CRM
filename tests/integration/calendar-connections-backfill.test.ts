/**
 * INT-01 (ADR-090) on a real database: the migration that adds provider and calendar connections must
 * keep every Google calendar user's links and sync cursor, and running its backfill again must change
 * nothing. Only Postgres proves the SQL (the partial unique indexes, the composite keys, the column-list
 * ON DELETE SET NULL, the trigger and the row-level security), so this runs the migration file's own
 * BACKFILL block, read from disk, against rows that look like production before the migration:
 * mailboxes with calendar state and links that have no connection.
 *
 * The block runs inside a transaction that is rolled back, so other integration files that share this
 * database never see the connections it makes.
 *
 * Skips cleanly when DATABASE_URL is not set.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

const MIGRATION = resolve(
  __dirname,
  '../../packages/db/prisma/migrations/20261212090000_provider_and_calendar_connections/migration.sql'
);
const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
// Stored as the field encryption would store it: the test client has no encryption, the text is only
// compared. Never a real credential.
const STORED_TOKEN = `v1:${'a'.repeat(16)}:${'b'.repeat(22)}:${'c'.repeat(24)}`;
const ROLLBACK = 'rollback-after-assertions';

/** The statements of the migration's BACKFILL block, comments removed. */
function backfillStatements(): string[] {
  const sql = readFileSync(MIGRATION, 'utf8');
  const begin = sql.indexOf('-- BACKFILL-BEGIN');
  const end = sql.indexOf('-- BACKFILL-END');
  if (begin < 0 || end < begin) throw new Error('the migration lost its BACKFILL markers');
  return sql
    .slice(begin, end)
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(/;\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

describeDb('provider and calendar connections on a real database (INT-01)', () => {
  const run = randomUUID().slice(0, 8);
  const tenant = `conn-a-${run}`;
  const otherTenant = `conn-b-${run}`;
  let prisma: PrismaClient;
  const ids: Record<string, string> = {};
  const users: Record<string, string> = {};
  let appointmentId: string;

  const addUser = async (tenantId: string, key: string) => {
    const id = `${tenantId}-${key}`;
    await prisma.user.create({
      data: { id, tenantId, email: `${key}-${run}-${tenantId}@example.invalid` },
    });
    users[key] = id;
    return id;
  };

  /** A user's own mailbox as production holds it before the migration. */
  const addMailbox = async (
    key: string,
    over: Record<string, unknown>,
    tenantId: string = tenant
  ) => {
    const userId = users[key] ?? (await addUser(tenantId, key));
    const kind = (over.kind as string | undefined) ?? 'GMAIL';
    const row = await prisma.emailMailbox.create({
      data: {
        tenantId,
        scope: 'USER',
        userId,
        kind,
        status: 'ACTIVE',
        fromAddress: `${key}@example.invalid`,
        accountAddress: `${key}@example.invalid`,
        oauthAccountId: kind === 'ZOHO' ? `zoho-${key}` : `sub-${key}-${run}`,
        oauthApiDomain: kind === 'ZOHO' ? 'mail.zoho.example.invalid' : null,
        refreshToken: STORED_TOKEN,
        grantedScopes: ['openid', SEND_SCOPE, CALENDAR_SCOPE],
        ...over,
      },
    });
    ids[key] = row.id;
    return row;
  };

  const addLink = (key: string, eventId: string, over: Record<string, unknown> = {}) =>
    prisma.calendarEventLink.create({
      data: {
        tenantId: tenant,
        mailboxId: ids[key],
        googleEventId: eventId,
        googleAccount: `sub:sub-${key}-${run}`,
        origin: 'GOOGLE',
        etag: `"etag-${eventId}"`,
        remoteUpdatedAt: new Date('2026-12-01T10:00:00.000Z'),
        localSyncedAt: new Date('2026-12-01T10:00:05.000Z'),
        pushAttempts: 2,
        nextPushAt: new Date('2026-12-02T10:00:00.000Z'),
        ...over,
      },
    });

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    for (const id of [tenant, otherTenant]) {
      await prisma.tenant.create({ data: { id, name: id, slug: id } });
    }
    const organizer = await addUser(tenant, 'organizer');
    const appointment = await prisma.appointment.create({
      data: {
        tenantId: tenant,
        organizerId: organizer,
        title: 'Site visit',
        startTime: new Date('2026-12-20T09:00:00.000Z'),
        endTime: new Date('2026-12-20T10:00:00.000Z'),
      },
    });
    appointmentId = appointment.id;

    // A: a healthy Google calendar user with a cursor, a failure streak and two links.
    await addMailbox('healthy', {
      calendarSyncToken: 'cursor-healthy',
      calendarSyncedAt: new Date('2026-12-10T08:00:00.000Z'),
      calendarNextSyncAt: new Date('2026-12-10T08:04:00.000Z'),
      calendarLockedUntil: new Date('2026-12-10T08:05:00.000Z'),
      calendarFailureCount: 2,
    });
    await addLink('healthy', 'event-from-google');
    await addLink('healthy', 'event-from-aurora', { origin: 'AURORA', appointmentId });
    // Google's permission was withdrawn: the reconnect card must still show after the move.
    await addMailbox('revoked', {
      calendarStatus: 'NEEDS_RECONNECT',
      calendarSyncToken: 'cursor-x',
    });
    // Mail token revoked: the Google grant cannot be used for the calendar either.
    await addMailbox('mail-error', { status: 'ERROR', lastErrorCode: 'TOKEN_REVOKED' });
    // Disconnected mail that still has links: the calendar keeps them for a later reconnect.
    await addMailbox('disconnected', {
      status: 'DISCONNECTED',
      refreshToken: null,
      grantedScopes: [],
    });
    await addLink('disconnected', 'event-disconnected');
    // A row reused for Zoho after it was Google: the token is Zoho's, the links are Google's.
    await addMailbox('now-zoho', { kind: 'ZOHO', grantedScopes: ['ZohoMail.messages.CREATE'] });
    await addLink('now-zoho', 'event-before-zoho');
    // Not Google calendar users at all: no connection must be made for them.
    await addMailbox('zoho-only', { kind: 'ZOHO', grantedScopes: ['ZohoMail.messages.CREATE'] });
    await addMailbox('no-calendar', { grantedScopes: ['openid', SEND_SCOPE] });
    await prisma.emailMailbox.create({
      data: {
        tenantId: tenant,
        scope: 'TENANT',
        kind: 'GMAIL',
        status: 'ACTIVE',
        fromAddress: `company@example.invalid`,
        accountAddress: `company@example.invalid`,
        refreshToken: STORED_TOKEN,
        grantedScopes: ['openid', SEND_SCOPE, CALENDAR_SCOPE],
      },
    });
  });

  afterAll(async () => {
    const tenants = [tenant, otherTenant];
    await prisma.calendarEventLink.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.calendarConnection.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.providerConnection.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.appointment.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.emailMailbox.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.user.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenants } } });
    await prisma.$disconnect();
  });

  /** Runs the backfill once or twice in a transaction that is rolled back; returns what it saw. */
  async function backfilled(times: number) {
    const seen: Array<Awaited<ReturnType<typeof snapshot>>> = [];
    const snapshot = async (tx: PrismaClient) => ({
      providers: await tx.providerConnection.findMany({
        where: { tenantId: tenant },
        orderBy: { id: 'asc' },
      }),
      calendars: await tx.calendarConnection.findMany({
        where: { tenantId: tenant },
        orderBy: { id: 'asc' },
      }),
      links: await tx.calendarEventLink.findMany({
        where: { tenantId: tenant },
        orderBy: { googleEventId: 'asc' },
      }),
      mailboxes: await tx.emailMailbox.findMany({
        where: { tenantId: tenant },
        orderBy: { id: 'asc' },
      }),
      stored: await tx.$queryRawUnsafe<Array<{ id: string; refreshToken: string | null }>>(
        `SELECT id, "refreshToken" FROM provider_connections WHERE "tenantId" = $1 ORDER BY id`,
        tenant
      ),
    });
    const before = {
      links: await prisma.calendarEventLink.findMany({
        where: { tenantId: tenant },
        orderBy: { googleEventId: 'asc' },
      }),
      mailboxes: await prisma.emailMailbox.findMany({
        where: { tenantId: tenant },
        orderBy: { id: 'asc' },
      }),
    };
    await prisma
      .$transaction(
        async (tx) => {
          for (let i = 0; i < times; i++) {
            for (const statement of backfillStatements()) await tx.$executeRawUnsafe(statement);
            seen.push(await snapshot(tx as unknown as PrismaClient));
          }
          throw new Error(ROLLBACK);
        },
        { timeout: 60_000, maxWait: 30_000 }
      )
      .catch((error: Error) => {
        if (error.message !== ROLLBACK) throw error;
      });
    return { before, seen };
  }

  it('gives every Google calendar mailbox a connection with its own id, and no one else', async () => {
    const { seen } = await backfilled(1);
    const [after] = seen;

    const connected = after.calendars.map((c) => c.id).sort();
    expect(connected).toEqual(
      ['healthy', 'revoked', 'mail-error', 'disconnected', 'now-zoho'].map((k) => ids[k]).sort()
    );
    expect(after.providers.map((p) => p.id).sort()).toEqual(connected);
    // Not made for: Zoho-only, Gmail without the calendar permission, the company mailbox.
    for (const key of ['zoho-only', 'no-calendar']) {
      expect(after.calendars.find((c) => c.id === ids[key])).toBeUndefined();
    }
    expect(after.calendars.every((c) => c.userId !== null && c.mode === 'TWO_WAY')).toBe(true);
    expect(after.providers.every((p) => p.scope === 'USER' && p.provider === 'GOOGLE')).toBe(true);
  });

  it('keeps every link: same row, same ids, same etags and push state, now under the connection', async () => {
    const { before, seen } = await backfilled(1);
    const [after] = seen;

    expect(after.links).toHaveLength(before.links.length);
    expect(before.links.length).toBe(4);
    for (const link of before.links) {
      const moved = after.links.find((l) => l.id === link.id);
      expect(moved).toBeDefined();
      expect(moved?.calendarConnectionId).toBe(link.mailboxId);
      // Nothing but the new column differs: ids, etag, times, retry state.
      expect({ ...moved, calendarConnectionId: null }).toEqual({
        ...link,
        calendarConnectionId: null,
      });
    }
    // The Aurora-made event keeps the id Google already knows: it is derived from the mailbox id, and the
    // connection has that id.
    const aurora = after.links.find((l) => l.origin === 'AURORA');
    expect(aurora?.calendarConnectionId).toBe(ids.healthy);
    expect(aurora?.appointmentId).toBe(appointmentId);
  });

  it('keeps the cursor, time stamps and failure count, and the reconnect state', async () => {
    const { seen } = await backfilled(1);
    const [after] = seen;
    const healthy = after.calendars.find((c) => c.id === ids.healthy);
    expect(healthy).toMatchObject({
      syncToken: 'cursor-healthy',
      failureCount: 2,
      status: 'ACTIVE',
      connectionId: ids.healthy,
      externalCalendarId: 'primary',
    });
    expect(healthy?.syncedAt).toEqual(new Date('2026-12-10T08:00:00.000Z'));
    expect(healthy?.nextSyncAt).toEqual(new Date('2026-12-10T08:04:00.000Z'));
    // A lease belongs to a worker that is gone by now: not copied.
    expect(healthy?.lockedUntil).toBeNull();

    expect(after.calendars.find((c) => c.id === ids.revoked)).toMatchObject({
      status: 'NEEDS_RECONNECT',
      syncToken: 'cursor-x',
    });
    expect(after.providers.find((p) => p.id === ids['mail-error'])).toMatchObject({
      status: 'NEEDS_RECONNECT',
    });
  });

  it('copies the stored credential as it is, only for a connected Gmail mailbox', async () => {
    const { seen } = await backfilled(1);
    const [after] = seen;
    const stored = Object.fromEntries(after.stored.map((r) => [r.id, r.refreshToken]));
    expect(stored[ids.healthy]).toBe(STORED_TOKEN);
    expect(stored[ids.revoked]).toBe(STORED_TOKEN);
    expect(stored[ids['disconnected']]).toBeNull();
    // The row that is Zoho now holds a Zoho token: never copied as a Google one.
    expect(stored[ids['now-zoho']]).toBeNull();
    const zoho = after.providers.find((p) => p.id === ids['now-zoho']);
    expect(zoho).toMatchObject({ status: 'DISCONNECTED', providerAccountId: null });
    expect(after.calendars.find((c) => c.id === ids['now-zoho'])?.status).toBe('DISCONNECTED');
    // The account identity of a Google mailbox is Google's stable id.
    const healthy = after.providers.find((p) => p.id === ids.healthy);
    expect(healthy).toMatchObject({
      providerAccountId: `sub-healthy-${run}`,
      accountAddress: 'healthy@example.invalid',
      grantedScopes: ['openid', SEND_SCOPE, CALENDAR_SCOPE],
      broker: 'SELF',
      authType: 'OAUTH2',
    });
  });

  it('changes no mailbox row', async () => {
    const { before, seen } = await backfilled(1);
    expect(seen[0].mailboxes).toEqual(before.mailboxes);
  });

  it('is idempotent: running it again changes nothing', async () => {
    const { seen } = await backfilled(2);
    const [first, second] = seen;
    expect(second.providers).toEqual(first.providers);
    expect(second.calendars).toEqual(first.calendars);
    expect(second.links).toEqual(first.links);
    expect(second.stored).toEqual(first.stored);
    expect(first.calendars.length).toBe(5);
  });

  describe('the keys', () => {
    const makeProvider = (tenantId: string, userId: string, over: Record<string, unknown> = {}) =>
      prisma.providerConnection.create({
        data: {
          tenantId,
          userId,
          provider: 'GOOGLE',
          refreshToken: STORED_TOKEN,
          providerAccountId: `acct-${randomUUID()}`,
          ...over,
        },
      });

    it('a calendar can only use a provider connection of its own tenant', async () => {
      const foreignUser = await addUser(otherTenant, 'foreign');
      const provider = await makeProvider(otherTenant, foreignUser);
      await expect(
        prisma.calendarConnection.create({
          data: { tenantId: tenant, userId: users.organizer, connectionId: provider.id },
        })
      ).rejects.toThrow();
    });

    it('a user has one two-way calendar; the same account is one connection', async () => {
      const userId = await addUser(tenant, 'keys');
      const provider = await makeProvider(tenant, userId, { providerAccountId: 'same' });
      await expect(makeProvider(tenant, userId, { providerAccountId: 'same' })).rejects.toThrow();
      await prisma.calendarConnection.create({
        data: { tenantId: tenant, userId, connectionId: provider.id },
      });
      const second = await makeProvider(tenant, userId);
      await expect(
        prisma.calendarConnection.create({
          data: { tenantId: tenant, userId, connectionId: second.id },
        })
      ).rejects.toThrow();
      // A busy-only calendar is not a write target: allowed beside it.
      await expect(
        prisma.calendarConnection.create({
          data: { tenantId: tenant, userId, connectionId: second.id, mode: 'BUSY_ONLY' },
        })
      ).resolves.toBeDefined();
    });

    it('a link needs an owner, and its event is unique per connection and account', async () => {
      const userId = await addUser(tenant, 'links');
      const provider = await makeProvider(tenant, userId);
      const calendar = await prisma.calendarConnection.create({
        data: { tenantId: tenant, userId, connectionId: provider.id },
      });
      const data = {
        tenantId: tenant,
        calendarConnectionId: calendar.id,
        googleEventId: 'e1',
        googleAccount: 'sub:1',
        origin: 'GOOGLE',
      };
      await prisma.calendarEventLink.create({ data });
      await expect(prisma.calendarEventLink.create({ data })).rejects.toThrow();
      // The same event under another Google account of the same connection is a different link.
      await expect(
        prisma.calendarEventLink.create({ data: { ...data, googleAccount: 'sub:2' } })
      ).resolves.toBeDefined();
      await expect(
        prisma.calendarEventLink.create({
          data: { tenantId: tenant, googleEventId: 'e2', origin: 'GOOGLE' },
        })
      ).rejects.toThrow();
      // A link cannot name another tenant's connection.
      await expect(
        prisma.calendarEventLink.create({
          data: { ...data, tenantId: otherTenant, googleEventId: 'e3' },
        })
      ).rejects.toThrow();
    });

    it('deleting a mailbox keeps the calendar connection and its links', async () => {
      const userId = await addUser(tenant, 'delete-mail');
      const mailbox = await addMailbox('delete-mail', {});
      const provider = await makeProvider(tenant, userId);
      const calendar = await prisma.calendarConnection.create({
        data: { id: mailbox.id, tenantId: tenant, userId, connectionId: provider.id },
      });
      const link = await prisma.calendarEventLink.create({
        data: {
          tenantId: tenant,
          mailboxId: mailbox.id,
          calendarConnectionId: calendar.id,
          googleEventId: 'kept',
          origin: 'GOOGLE',
        },
      });

      await prisma.emailMailbox.delete({ where: { id: mailbox.id } });

      const after = await prisma.calendarEventLink.findUnique({ where: { id: link.id } });
      expect(after).toMatchObject({ mailboxId: null, calendarConnectionId: calendar.id });
      expect(await prisma.calendarConnection.count({ where: { id: calendar.id } })).toBe(1);
    });

    it('a link the previous release writes under a mailbox gets its connection', async () => {
      const userId = await addUser(tenant, 'rolling');
      const mailbox = await addMailbox('rolling', {});
      const provider = await makeProvider(tenant, userId);
      await prisma.calendarConnection.create({
        data: { id: mailbox.id, tenantId: tenant, userId, connectionId: provider.id },
      });

      const link = await prisma.calendarEventLink.create({
        data: { tenantId: tenant, mailboxId: mailbox.id, googleEventId: 'old', origin: 'GOOGLE' },
      });

      expect(link.calendarConnectionId).toBe(mailbox.id);
    });

    it('deleting a user deletes their calendar connection and its links', async () => {
      const userId = await addUser(tenant, 'gone');
      const provider = await makeProvider(tenant, userId);
      const calendar = await prisma.calendarConnection.create({
        data: { tenantId: tenant, userId, connectionId: provider.id },
      });
      await prisma.calendarEventLink.create({
        data: {
          tenantId: tenant,
          calendarConnectionId: calendar.id,
          googleEventId: 'x',
          origin: 'GOOGLE',
        },
      });

      await prisma.user.delete({ where: { id: userId } });

      expect(await prisma.calendarConnection.count({ where: { id: calendar.id } })).toBe(0);
      expect(await prisma.providerConnection.count({ where: { id: provider.id } })).toBe(0);
      expect(
        await prisma.calendarEventLink.count({ where: { calendarConnectionId: calendar.id } })
      ).toBe(0);
    });

    it('the new tables are tenant-isolated by row-level security', async () => {
      const rows = await prisma.$queryRawUnsafe<
        Array<{ relname: string; relrowsecurity: boolean; policies: number }>
      >(
        `SELECT c.relname, c.relrowsecurity,
                (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = c.relname) AS policies
         FROM pg_class c
         WHERE c.relname IN ('provider_connections', 'calendar_connections', 'calendar_oauth_states')
         ORDER BY c.relname`
      );
      expect(rows).toEqual([
        { relname: 'calendar_connections', relrowsecurity: true, policies: 1 },
        { relname: 'calendar_oauth_states', relrowsecurity: true, policies: 1 },
        { relname: 'provider_connections', relrowsecurity: true, policies: 1 },
      ]);
    });
  });
});
