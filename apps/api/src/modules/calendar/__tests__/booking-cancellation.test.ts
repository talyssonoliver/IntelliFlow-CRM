/**
 * The booker cancellation notice around its reads: they run in one transaction that names the
 * appointment's workspace first, the email goes out after that transaction, the host is looked
 * up among the workspace's members, and every public booking whose email is not sent is logged
 * with a fixed reason and no personal data.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { notifyBookerOfCancellation } from '../booking-cancellation';

const BOOKER = 'ada@example.invalid';
const NOW = new Date('2027-01-10T09:00:00Z');
const RECORD = {
  id: 'appt-1',
  tenantId: 'tenant-1',
  bookedVia: 'PUBLIC_LINK',
  bookerEmail: BOOKER,
};

function stored(overrides: Record<string, unknown> = {}) {
  return {
    status: 'CANCELLED',
    bookedVia: 'PUBLIC_LINK',
    bookerEmail: BOOKER,
    startTime: new Date('2027-02-01T10:00:00Z'),
    endTime: new Date('2027-02-01T10:30:00Z'),
    timezone: 'Europe/London',
    eventTypeId: 'event-1',
    organizerId: 'host-1',
    ...overrides,
  };
}

function fakeDb(row: unknown) {
  const steps: string[] = [];
  const tx = {
    $executeRaw: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      steps.push(`workspace:${String(values[0])}`);
      return Promise.resolve(strings.join('?'));
    }),
    appointment: {
      findFirst: vi.fn(async () => {
        steps.push('appointment');
        return row;
      }),
    },
    eventType: {
      findFirst: vi.fn(async () => ({ name: 'Home visit', hostUserId: 'host-1' })),
    },
    tenant: { findUnique: vi.fn(async () => ({ name: 'Bright & Clean' })) },
    appointmentSettings: { findUnique: vi.fn(async () => null) },
    user: { findFirst: vi.fn(async () => ({ email: 'host@firm.example.invalid' })) },
  };
  const db = {
    $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => {
      steps.push('begin');
      const result = await work(tx);
      steps.push('end');
      return result;
    }),
  };
  const sendEmail = vi.fn(async () => {
    steps.push('send');
    return { isFailure: false };
  });
  return { db: db as never, tx, steps, sender: { sendEmail } };
}

afterEach(() => vi.restoreAllMocks());

describe('notifyBookerOfCancellation reads', () => {
  it('names the workspace for the transaction before reading, and sends after it', async () => {
    const { db, tx, steps, sender } = fakeDb(stored());

    await expect(notifyBookerOfCancellation(db, RECORD, sender, NOW)).resolves.toBe('sent');

    expect(steps.slice(0, 3)).toEqual(['begin', 'workspace:tenant-1', 'appointment']);
    expect(steps.indexOf('send')).toBeGreaterThan(steps.indexOf('end'));
    const statement = await tx.$executeRaw.mock.results[0]!.value;
    expect(statement).toBe("SELECT set_config('app.current_tenant_id', ?, true)");
  });

  it('looks the host up among the members of the workspace', async () => {
    const { db, tx, sender } = fakeDb(stored());
    await notifyBookerOfCancellation(db, RECORD, sender, NOW);
    const where = (tx.user.findFirst.mock.calls[0] as unknown as [{ where: any }])[0].where;
    expect(where.id).toBe('host-1');
    expect(where.tenantId).toBeUndefined();
    expect(JSON.stringify(where.OR)).toContain('memberships');
  });

  it('reads nothing for an appointment that was not booked on the public page', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, sender } = fakeDb(stored());
    await expect(
      notifyBookerOfCancellation(db, { id: 'appt-1', tenantId: 'tenant-1' }, sender, NOW)
    ).resolves.toBe('not-a-public-booking');
    expect((db as { $transaction: ReturnType<typeof vi.fn> }).$transaction).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('notifyBookerOfCancellation logs what it does not send', () => {
  it.each([
    ['not-cancelled', stored({ status: 'SCHEDULED' })],
    ['in-the-past', stored({ endTime: new Date('2027-01-10T08:00:00Z') })],
    ['not-a-public-booking', stored({ bookedVia: null })],
  ])('logs %s with the reason only, and sends nothing', async (reason, row) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db, sender } = fakeDb(row);

    await expect(notifyBookerOfCancellation(db, RECORD, sender, NOW)).resolves.toBe(reason);

    expect(sender.sendEmail).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[public-booking] Booking email was not sent', {
      kind: 'booker-cancellation',
      reason,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(BOOKER);
  });

  it('logs a missing sender with the reason only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { db } = fakeDb(stored());
    await expect(notifyBookerOfCancellation(db, RECORD, undefined, NOW)).resolves.toBe('no-sender');
    expect(warn).toHaveBeenCalledWith('[public-booking] Booking email was not sent', {
      kind: 'booker-cancellation',
      reason: 'no-sender',
    });
  });
});
