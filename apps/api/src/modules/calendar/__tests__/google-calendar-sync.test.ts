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
  getApiPrisma: () => ({ $queryRaw: ticks.queryRaw }),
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
  createCalendarSyncDeps,
  runCalendarSync,
  runCalendarSyncTick,
} from '../google-calendar-sync';
import {
  NOW,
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

    // Nothing was written back, so the round is not counted as a success.
    await expect(runCalendarSync(sync)).resolves.toMatchObject({ mailboxesSynced: 0 });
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

describe('the ownership number (generation): a round that lost the connection writes nothing', () => {
  /** Runs `change` once, the first time the round asks Google for a page. */
  function onFirstPage(change: () => void) {
    const real = h.google.fetchChanges.bind(h.google);
    let armed = true;
    h.google.fetchChanges = (async (...args: Parameters<typeof real>) => {
      if (armed) {
        armed = false;
        change();
      }
      return real(...args);
    }) as typeof real;
  }
  // A connect or disconnect: the number moves on (the new owner's own round is not what these look at).
  const moveOn = () => {
    h.connection().generation += 1;
  };

  it('imports nothing when the connection changed hands while the page was in flight, and counts no failure', async () => {
    const sync = h.setup({ calendarConnection: [connectionRow()] });
    h.google.put('evt-1', { title: 'Lunch' });
    onFirstPage(moveOn);

    const report = await runCalendarSync(sync);

    expect(h.appointments()).toHaveLength(0);
    expect(h.links()).toHaveLength(0);
    expect(report).toMatchObject({ failures: 0, itemFailures: 0, mailboxesSynced: 0 });
    // Not even the outcome is written: the new owner's state stands.
    expect(h.connection().syncToken).toBeNull();
    expect(h.connection().failureCount).toBe(0);
  });

  it('asks for no further page once it lost the connection (the next page would use the old account)', async () => {
    const sync = h.setup({ calendarConnection: [connectionRow()] });
    h.google.pageSize = 1;
    h.google.put('evt-1', { title: 'One' });
    h.google.put('evt-2', { title: 'Two' });
    const real = h.google.fetchChanges.bind(h.google);
    h.google.fetchChanges = (async (...args: Parameters<typeof real>) => {
      const result = await real(...args);
      moveOn(); // lost during the first request
      return result;
    }) as typeof real;

    await runCalendarSync(sync);

    expect(h.google.log.filter((l) => l.startsWith('fetchChanges'))).toHaveLength(1);
  });

  it('creates no event in Google, and writes no link, once it lost the connection during the pull', async () => {
    const sync = h.setup({
      calendarConnection: [connectionRow()],
      appointment: [appointmentRow()],
    });
    onFirstPage(moveOn);

    await runCalendarSync(sync);

    expect(h.google.log.filter((l) => l.startsWith('createEvent'))).toEqual([]);
    expect(h.links()).toHaveLength(0);
  });

  it('does not write the answer of a create that was in flight when the connection changed hands', async () => {
    const sync = h.setup({
      calendarConnection: [connectionRow()],
      appointment: [appointmentRow()],
    });
    const real = h.google.createEvent.bind(h.google);
    h.google.createEvent = (async (...args: Parameters<typeof real>) => {
      const result = await real(...args);
      moveOn();
      return result;
    }) as typeof real;

    const report = await runCalendarSync(sync);

    // Google has the event; nothing of the answer was kept, and it is not a failed item.
    expect(h.links().every((l: any) => l.pending === true && l.etag === null)).toBe(true);
    expect(report.itemFailures).toBe(0);
    expect(report.pushedCreated).toBe(0);
  });

  it('a failed token read is a failed round: backed off, flagged on the credential, still ACTIVE', async () => {
    const sync = h.setup({ calendarConnection: [connectionRow()] });
    const flagged = vi.fn(async () => ({ count: 1 }));
    Object.assign(h.db.providerConnection, {
      findFirst: vi.fn(async () => {
        throw new Error('[field-encryption] cannot decrypt');
      }),
      updateMany: flagged,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const report = await runCalendarSync(sync);

    expect(report.failures).toBe(1);
    expect(h.connection()).toMatchObject({ status: 'ACTIVE', failureCount: 1, lockedUntil: null });
    expect(h.connection().nextSyncAt.getTime()).toBeGreaterThan(NOW.getTime());
    expect((flagged.mock.calls[0] as any)[0].data).toEqual({ lastErrorCode: 'TOKEN_UNREADABLE' });
    expect(JSON.stringify(errors.mock.calls)).not.toContain('stored-refresh');
    errors.mockRestore();
  });
});

describe('production wiring', () => {
  it('hands the round the booking cancellation notice', async () => {
    const deps = await createCalendarSyncDeps();
    expect(typeof deps.notifyCancelled).toBe('function');
    // An appointment that was not booked on the public page needs no read and no email.
    await expect(
      deps.notifyCancelled!({ id: 'a', tenantId: 't', bookedVia: 'IN_APP', bookerEmail: 'x' })
    ).resolves.toBe('not-a-public-booking');
  });
});
