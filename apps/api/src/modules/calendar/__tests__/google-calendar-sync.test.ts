/**
 * MVP-013: the Google Calendar sync engine around its directions: which mailboxes it takes, the lease,
 * what a failure does, the reconnect state when Google withdraws the calendar permission, and the time
 * budget.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CalendarSyncError } from '@intelliflow/application';
import { Result } from '@intelliflow/domain';

const mocks = vi.hoisted(() => ({
  getOAuthAccess: vi.fn(),
  hasOAuthClient: vi.fn(),
  forgetAccessToken: vi.fn(),
}));
const ticks = vi.hoisted(() => ({ queryRaw: vi.fn() }));
vi.mock('../../../container.js', () => ({
  container: { adapters: { mailboxTransports: {} } },
}));
vi.mock('@intelliflow/db', async (original) => ({
  ...(await original<object>()),
  prisma: { $queryRaw: ticks.queryRaw },
}));
vi.mock('../../email/mailbox-transport', () => ({
  getOAuthAccess: mocks.getOAuthAccess,
  hasOAuthClient: mocks.hasOAuthClient,
  forgetAccessToken: mocks.forgetAccessToken,
  oauthClientEnvNames: () => ['EMAIL_OAUTH_GOOGLE_CLIENT_ID'],
}));

import {
  CALENDAR_SYNC_INTERVAL_MS,
  calendarSyncEnabled,
  runCalendarSync,
  runCalendarSyncTick,
} from '../google-calendar-sync';
import {
  NOW,
  TENANT,
  appointmentRow,
  authFailure,
  createSyncHarness,
  connectionRow,
} from './google-calendar-harness';

const h = createSyncHarness();
let warn: ReturnType<typeof vi.spyOn>;
const after = (ms: number) => new Date(NOW.getTime() + ms);

beforeEach(() => {
  mocks.hasOAuthClient.mockReturnValue(true);
  mocks.getOAuthAccess.mockImplementation(async (_p: unknown, row: { tokenVersion: number }) => ({
    accessToken: 'access',
    tokenVersion: row.tokenVersion,
  }));
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('which calendar connections it syncs', () => {
  it.each([
    ['a Microsoft connection (not built yet)', { provider: 'MICROSOFT' }],
    ['a connection without the calendar permission', { grantedScopes: ['openid'] }],
    ['a connection that needs a reconnect', { status: 'NEEDS_RECONNECT' }],
    ['a paused connection', { status: 'PAUSED' }],
    ['a connection whose credential needs a reconnect', { credentialStatus: 'NEEDS_RECONNECT' }],
    ['a one-way connection', { mode: 'IMPORT_ONLY' }],
    ['a connection not due yet', { nextSyncAt: after(60_000) }],
    ['a connection another worker holds', { lockedUntil: after(60_000) }],
  ])('leaves %s alone', async (_name, over) => {
    const sync = h.setup({ calendarConnection: [connectionRow(over)] });

    const report = await runCalendarSync(sync);

    expect(report.mailboxesSynced).toBe(0);
    expect(h.google.log).toEqual([]);
  });

  it('syncs a connection with no mailbox anywhere: the calendar does not depend on mail (INT-03)', async () => {
    // The harness has no mailbox table at all: the sync reads calendar and provider connections only.
    const sync = h.setup({ calendarConnection: [connectionRow()] });

    const report = await runCalendarSync(sync);

    expect(report.mailboxesSynced).toBe(1);
    expect(Object.keys(h.db.tables)).not.toContain('emailMailbox');
  });

  it('takes the wider calendar permission as well as events', async () => {
    const sync = h.setup({
      calendarConnection: [
        connectionRow({ grantedScopes: ['https://www.googleapis.com/auth/calendar'] }),
      ],
    });

    const report = await runCalendarSync(sync);

    expect(report.mailboxesSynced).toBe(1);
  });

  it('syncs every due mailbox in one tick, oldest due first', async () => {
    const sync = h.setup({
      calendarConnection: [
        connectionRow({ id: 'late', nextSyncAt: after(-1_000) }),
        connectionRow({ id: 'early', nextSyncAt: after(-60_000) }),
      ],
    });
    const order: string[] = [];
    sync.gatewayFor = (row) => {
      order.push(row.id);
      return h.google;
    };

    const report = await runCalendarSync(sync);

    expect(report.mailboxesSynced).toBe(2);
    expect(order).toEqual(['early', 'late']);
  });

  it('is released after the round, not left under its lease', async () => {
    const sync = h.setup();

    await runCalendarSync(sync);

    expect(h.connection().lockedUntil).toBeNull();
  });
});

describe('the row changes, or there is no Google client', () => {
  it('does not sync a mailbox that stopped qualifying between the claim and the read', async () => {
    const sync = h.setup();
    h.db.calendarConnection.findFirst.mockResolvedValueOnce(
      connectionRow({ status: 'NEEDS_RECONNECT' })
    );

    const report = await runCalendarSync(sync);

    expect(report.mailboxesSynced).toBe(0);
    expect(h.google.log).toEqual([]);
    expect(h.connection().nextSyncAt).toEqual(after(CALENDAR_SYNC_INTERVAL_MS));
  });

  it('waits the interval, without counting a failure, when this process has no Google client', async () => {
    mocks.hasOAuthClient.mockReturnValue(false);
    const sync = h.setup();

    const report = await runCalendarSync(sync);

    expect(report).toMatchObject({ mailboxesSynced: 0, failures: 0 });
    expect(h.google.log).toEqual([]);
    expect(h.connection()).toMatchObject({
      failureCount: 0,
      nextSyncAt: after(CALENDAR_SYNC_INTERVAL_MS),
    });
    expect(warn).toHaveBeenCalled();
  });

  it('writes nothing back when the credentials moved on during the round (a reconnect)', async () => {
    mocks.getOAuthAccess.mockResolvedValue({ accessToken: 'access', tokenVersion: 7 });
    const sync = h.setup();
    h.google.put('ev-1');

    await runCalendarSync(sync);

    // The release is keyed on the credentials it read: no match, so no token and no schedule.
    expect(h.connection().syncToken).toBeNull();
    expect(h.connection().syncedAt).toBeNull();
  });

  it('leaves the lease to run out when another worker has the mailbox now', async () => {
    const sync = h.setup();
    h.db.failures.set(
      'calendarConnection.update',
      Object.assign(new Error('gone'), { code: 'P2025' })
    );

    await expect(runCalendarSync(sync)).resolves.toMatchObject({ mailboxesSynced: 1 });
  });

  it('treats a database error while saving the outcome as a failed round, and backs off', async () => {
    const sync = h.setup();
    h.db.failures.set(
      'calendarConnection.update',
      Object.assign(new Error('down'), { code: 'P1001' })
    );

    const report = await runCalendarSync(sync);

    expect(report.failures).toBe(1);
    expect(h.connection()).toMatchObject({
      failureCount: 1,
      nextSyncAt: after(2 * CALENDAR_SYNC_INTERVAL_MS),
    });
  });
});

describe('a credential whose token cannot be decrypted (#1627)', () => {
  const decryptFailure = () => new Error('[field-encryption] decrypt failed');
  let errors: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  /** The first credential read fails; `others` are the stored credentials the key is tried on. */
  function breakRead(sync: ReturnType<typeof h.setup>, others: Array<string | Error>) {
    const db = sync.prisma as any;
    db.providerConnection.findFirst.mockRejectedValueOnce(decryptFailure());
    // Paged by id like the real query: a page after the last id is empty.
    db.providerConnection.findMany = vi.fn(async ({ where }: any) =>
      where.id?.gt ? [] : others.map((_, i) => ({ id: `other-${i}` }))
    );
    db.emailMailbox = { findMany: vi.fn(async () => []), findFirst: vi.fn() };
    for (const other of others) {
      if (other instanceof Error) db.providerConnection.findFirst.mockRejectedValueOnce(other);
      else db.providerConnection.findFirst.mockResolvedValueOnce({ refreshToken: other });
    }
  }

  it('marks the connection for a reconnect when another credential decrypts with the same key', async () => {
    const sync = h.setup();
    breakRead(sync, ['a plain token']);

    const report = await runCalendarSync(sync);

    expect(report).toMatchObject({ reconnects: 1, mailboxesSynced: 0, failures: 0 });
    expect(h.connection()).toMatchObject({ status: 'NEEDS_RECONNECT', lockedUntil: null });
    expect(h.google.log).toEqual([]);
    expect(JSON.stringify(errors.mock.calls)).not.toContain('a plain token');
  });

  it('leaves it ACTIVE and only reschedules it when no other credential decrypts (a key outage)', async () => {
    const sync = h.setup();
    breakRead(sync, [decryptFailure(), decryptFailure()]);

    const report = await runCalendarSync(sync);

    expect(report).toMatchObject({ reconnects: 0, mailboxesSynced: 0 });
    expect(h.connection()).toMatchObject({
      status: 'ACTIVE',
      lockedUntil: null,
      nextSyncAt: after(CALENDAR_SYNC_INTERVAL_MS),
    });
    expect(JSON.stringify(errors.mock.calls)).toContain('PRISMA_FIELD_ENCRYPTION_KEY');
  });

  it('does not count a stored value the extension passed through unchanged as proof the key works', async () => {
    const sync = h.setup();
    breakRead(sync, ['v1:still-ciphertext']);

    await runCalendarSync(sync);

    expect(h.connection().status).toBe('ACTIVE');
  });

  it('tries only credentials of the same tenant, mailboxes included and not excluded by id', async () => {
    const sync = h.setup();
    breakRead(sync, ['a plain token']);
    const db = sync.prisma as any;

    await runCalendarSync(sync);

    const calendarProbe = db.providerConnection.findMany.mock.calls[0][0];
    const mailboxProbe = db.emailMailbox.findMany.mock.calls[0]?.[0];
    expect(calendarProbe.where).toMatchObject({ tenantId: TENANT, status: 'ACTIVE' });
    // The damaged credential is skipped by id among the calendar credentials only: a mailbox may hold
    // the same id (the backfill copied them) and its token is independent.
    expect(calendarProbe.where.id).toBeUndefined();
    expect(h.connection().status).toBe('NEEDS_RECONNECT');
    expect(mailboxProbe).toBeUndefined(); // the calendar credential already proved the key
  });

  it('probes the tenant mailboxes, whatever their id, when no other calendar credential decrypts', async () => {
    const sync = h.setup();
    const db = sync.prisma as any;
    db.providerConnection.findFirst.mockRejectedValueOnce(decryptFailure());
    db.providerConnection.findMany = vi.fn(async () => []);
    db.emailMailbox = {
      // A mailbox with the same id as the damaged calendar credential.
      findMany: vi.fn(async ({ where }: any) => (where.id?.gt ? [] : [{ id: 'pc-1' }])),
      findFirst: vi.fn(async () => ({ refreshToken: 'a plain mailbox token' })),
    };

    await runCalendarSync(sync);

    expect(db.emailMailbox.findMany.mock.calls[0][0].where).toMatchObject({ tenantId: TENANT });
    expect(db.emailMailbox.findMany.mock.calls[0][0].where.id).toBeUndefined();
    expect(h.connection().status).toBe('NEEDS_RECONNECT');
  });

  it('pages on through the tenant when a whole batch is damaged, until one decrypts', async () => {
    const sync = h.setup();
    const db = sync.prisma as any;
    const first = Array.from({ length: 25 }, (_, i) => ({ id: `a-${String(i).padStart(2, '0')}` }));
    db.providerConnection.findFirst.mockRejectedValueOnce(decryptFailure());
    db.providerConnection.findMany = vi.fn(async ({ where }: any) => {
      if (!where.id?.gt) return first;
      return where.id.gt === 'a-24' ? [{ id: 'b-00' }] : [];
    });
    db.emailMailbox = { findMany: vi.fn(async () => []), findFirst: vi.fn() };
    db.providerConnection.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.id === 'b-00') return { refreshToken: 'a plain token' };
      throw decryptFailure();
    });

    await runCalendarSync(sync);

    expect(db.providerConnection.findMany).toHaveBeenCalledTimes(2);
    expect(db.providerConnection.findMany.mock.calls[1][0].where.id).toEqual({ gt: 'a-24' });
    expect(h.connection().status).toBe('NEEDS_RECONNECT');
  });

  it('stops on a database error while trying the key, rather than marking the connection', async () => {
    const sync = h.setup();
    breakRead(sync, [Object.assign(new Error('down'), { code: 'P1001' })]);

    await expect(runCalendarSync(sync)).rejects.toThrow('down');

    expect(h.connection().status).toBe('ACTIVE');
  });
});

describe('the lease is checked before and during the round', () => {
  it('loads the connection only under the lease it claimed, and runs nothing when it is gone', async () => {
    const sync = h.setup();
    h.db.calendarConnection.findFirst.mockImplementationOnce(async ({ where }: any) => {
      // Another worker (or a cleared lease) now owns the row: the claim's lease no longer matches.
      expect(where.lockedUntil).toEqual(h.connection().lockedUntil);
      return null;
    });

    const report = await runCalendarSync(sync);

    expect(report).toMatchObject({ mailboxesSynced: 0, failures: 0 });
    expect(h.google.log).toEqual([]);
  });

  it('aborts the round, writing nothing, when the account-change reset finds the lease gone', async () => {
    const sync = h.setup({
      calendarConnection: [
        connectionRow({
          syncToken: `resume:${JSON.stringify({ t: 'x', h: NOW.toISOString(), k: 'sub:previous' })}`,
        }),
      ],
    });
    let guard: any;
    h.db.calendarConnection.updateMany.mockImplementationOnce(async ({ where }: any) => {
      guard = where;
      return { count: 0 }; // another worker holds the row now
    });

    const report = await runCalendarSync(sync);

    expect(guard).toMatchObject({
      id: 'cc-1',
      lockedUntil: expect.any(Date),
      connection: { id: 'pc-1', tokenVersion: 0 },
    });
    expect(report).toMatchObject({ mailboxesSynced: 0, failures: 0, reconnects: 0 });
    expect(h.google.log).toEqual([]);
    expect(h.db.calendarConnection.update).not.toHaveBeenCalled();
  });
});

describe('a lease lost while a round is writing (the cursor names this account, or none)', () => {
  it('checks the lease before reading anything, whatever the saved cursor', async () => {
    const sync = h.setup();
    let checks = 0;
    const original = h.db.calendarConnection.findFirst.getMockImplementation();
    h.db.calendarConnection.findFirst.mockImplementation(async (args: any) => {
      checks += 1;
      return checks === 1 ? original!(args) : null; // the load finds the lease, the pull's check does not
    });

    const report = await runCalendarSync(sync);

    expect(report).toMatchObject({ mailboxesSynced: 0, failures: 0 });
    expect(h.google.log).toEqual([]);
    expect(h.db.appointment.create).not.toHaveBeenCalled();
  });

  it('writes no appointment or link when the lease is gone as the import commits', async () => {
    const sync = h.setup();
    h.google.put('ev-late', { title: 'Must not be imported' });
    // The first update of the connection row inside a write is the lease fence: it finds the lease gone.
    h.db.calendarConnection.updateMany.mockResolvedValueOnce({ count: 0 });

    const report = await runCalendarSync(sync);

    expect(report).toMatchObject({ mailboxesSynced: 0, failures: 0, imported: 0 });
    expect(h.appointments()).toHaveLength(0);
    expect(h.links()).toHaveLength(0);
  });
});

describe('Google withdraws the calendar permission', () => {
  it('marks the mailbox for a reconnect and stops syncing it, without backing off', async () => {
    const sync = h.setup();
    // Refused with the fresh access token too: the permission is gone.
    h.google.fetchChanges = async () => Result.fail(authFailure()) as any;

    const report = await runCalendarSync(sync);

    expect(report).toMatchObject({ reconnects: 1, failures: 0 });
    expect(h.connection()).toMatchObject({
      status: 'NEEDS_RECONNECT',
      failureCount: 0,
      lockedUntil: null,
    });
    // Not claimed again until the user connects.
    h.google.log.length = 0;
    const later = await runCalendarSync({ ...sync, now: () => after(60 * 60_000) });
    expect(later.mailboxesSynced).toBe(0);
    expect(h.google.log).toEqual([]);
  });
});

describe('a round that fails', () => {
  it('backs off, doubling each time, and never changes the connection or credential status', async () => {
    const sync = h.setup();
    h.google.failNext.set('fetchChanges', new CalendarSyncError('google', 'Bad gateway'));

    const first = await runCalendarSync(sync);

    expect(first.failures).toBe(1);
    expect(h.connection().connection.status).toBe('ACTIVE');
    expect(h.connection()).toMatchObject({
      status: 'ACTIVE',
      failureCount: 1,
      nextSyncAt: after(2 * CALENDAR_SYNC_INTERVAL_MS),
      lockedUntil: null,
    });

    h.connection().nextSyncAt = null;
    h.google.failNext.set('fetchChanges', new CalendarSyncError('google', 'Bad gateway'));
    await runCalendarSync(sync);
    expect(h.connection().failureCount).toBe(2);
    expect(h.connection().nextSyncAt).toEqual(after(4 * CALENDAR_SYNC_INTERVAL_MS));
  });

  it('never backs off for more than six hours', async () => {
    const sync = h.setup({ calendarConnection: [connectionRow({ failureCount: 20 })] });
    h.google.failNext.set('fetchChanges', new CalendarSyncError('google', 'down'));

    await runCalendarSync(sync);

    expect(h.connection().nextSyncAt).toEqual(after(6 * 60 * 60_000));
  });

  it('starts again from zero after a good round', async () => {
    const sync = h.setup({ calendarConnection: [connectionRow({ failureCount: 3 })] });

    await runCalendarSync(sync);

    expect(h.connection().failureCount).toBe(0);
  });

  it('logs the kind of failure, never what was in the calendar', async () => {
    const sync = h.setup();
    h.google.put('ev-1', { title: 'Private meeting about a divorce' });
    h.google.failNext.set('fetchChanges', new CalendarSyncError('google', 'Bad request'));

    await runCalendarSync(sync);

    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('calendar-sync');
    expect(logged).not.toContain('divorce');
    expect(logged).not.toContain('access');
  });
});

describe('the time budget', () => {
  it('stops without starting an item once the round’s time is spent, and is due again at once', async () => {
    // The claim and the budget read the clock; every read after that is past the budget.
    let reads = 0;
    const sync = h.setup({ appointment: [appointmentRow()] }, () => {
      reads += 1;
      return reads <= 3 ? new Date(NOW) : after(60 * 60_000);
    });
    h.google.put('ev-1');

    const report = await runCalendarSync(sync);

    expect(h.google.log).toEqual([]);
    expect(report.mailboxesSynced).toBe(1);
    // Due again at once: no later than the moment the round ended.
    expect(h.connection().nextSyncAt.getTime()).toBeLessThanOrEqual(after(60 * 60_000).getTime());
  });

  it('does not take another mailbox once the tick’s time is spent', async () => {
    let reads = 0;
    const sync = h.setup(
      { calendarConnection: [connectionRow({ id: 'one' }), connectionRow({ id: 'two' })] },
      () => {
        reads += 1;
        // The first mailbox is claimed on time; the second claim comes after the tick budget.
        return reads <= 4 ? new Date(NOW) : after(10 * 60_000);
      }
    );

    const report = await runCalendarSync(sync);

    expect(report.mailboxesSynced).toBe(1);
  });
});

describe('the shared tick (MVP-013)', () => {
  const log = { warn: vi.fn(), info: vi.fn() };
  beforeEach(() => {
    log.warn.mockClear();
    log.info.mockClear();
    ticks.queryRaw.mockReset().mockResolvedValue([]);
  });

  it.each([
    [{}, true],
    [{ GOOGLE_CALENDAR_SYNC: 'on' }, true],
    [{ GOOGLE_CALENDAR_SYNC: '' }, true],
    [{ GOOGLE_CALENDAR_SYNC: 'off' }, false],
    [{ GOOGLE_CALENDAR_SYNC: ' OFF ' }, false],
  ])('is %j enabled: %s', (env, enabled) => {
    expect(calendarSyncEnabled(env as NodeJS.ProcessEnv)).toBe(enabled);
  });

  it('does nothing at all when switched off', async () => {
    await runCalendarSyncTick({ GOOGLE_CALENDAR_SYNC: 'off' }, log);

    expect(ticks.queryRaw).not.toHaveBeenCalled();
  });

  it('claims due mailboxes when on, and says nothing when there was nothing to do', async () => {
    await runCalendarSyncTick({}, log);

    expect(ticks.queryRaw).toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it('never throws: a failure is logged by its class, never its message, and the tick goes on', async () => {
    ticks.queryRaw.mockRejectedValue(new Error('password=hunter2 refused'));

    await expect(runCalendarSyncTick({}, log)).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledWith('[calendar-sync] tick failed', expect.anything());
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('hunter2');
  });
});
