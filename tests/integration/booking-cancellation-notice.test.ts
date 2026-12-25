/**
 * The booker of a public booking hears about a cancellation by the business, read from the
 * stored appointment on a real Postgres: the booker email and `bookedVia` columns, the event
 * type name, the host's email (reply-to), the firm name and the appointment's own timezone.
 * Appointments made inside the app, or not cancelled, send nothing.
 *
 * Skips cleanly (with a visible reason) when DATABASE_URL is not set.
 */
import { randomBytes } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { notifyBookerOfCancellation } from '../../apps/api/src/modules/calendar/booking-cancellation';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
if (!DB_URL) console.log('Skipping booking-cancellation integration test: DATABASE_URL not set');

const suffix = randomBytes(4).toString('hex');
const TENANT = `bcn-tenant-${suffix}`;
const HOST = `bcn-host-${suffix}`;
const EVENT = `bcn-event-${suffix}`;
const BOOKER = `booker-${suffix}@example.invalid`;
const HOST_EMAIL = `host-${suffix}@example.invalid`;
const START = new Date('2027-03-01T15:00:00Z');
const END = new Date('2027-03-01T15:45:00Z');

describeDb('notifyBookerOfCancellation (real database)', () => {
  let prisma: PrismaClient;

  async function appointment(data: Record<string, unknown>) {
    return prisma.appointment.create({
      data: {
        title: 'Deep clean',
        startTime: START,
        endTime: END,
        organizerId: HOST,
        tenantId: TENANT,
        timezone: 'America/New_York',
        ...data,
      },
    });
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });
    await prisma.tenant.create({ data: { id: TENANT, name: 'Bright & Clean', slug: TENANT } });
    await prisma.user.create({ data: { id: HOST, tenantId: TENANT, email: HOST_EMAIL } });
    await prisma.eventType.create({
      data: {
        id: EVENT,
        tenantId: TENANT,
        name: 'Home visit',
        slug: `home-visit-${suffix}`,
        hostUserId: HOST,
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.appointment.deleteMany({ where: { tenantId: TENANT } });
    await prisma.eventType.deleteMany({ where: { tenantId: TENANT } });
    await prisma.user.deleteMany({ where: { tenantId: TENANT } });
    await prisma.tenant.deleteMany({ where: { id: TENANT } });
    await prisma.$disconnect();
  });

  it('sends one fixed cancellation to the booker, built from the stored rows', async () => {
    const row = await appointment({
      status: 'CANCELLED',
      cancelledAt: new Date(),
      eventTypeId: EVENT,
      bookedVia: 'PUBLIC_LINK',
      bookerEmail: BOOKER,
      bookerName: 'Sofia Marchetti',
    });
    const sendEmail = vi.fn().mockResolvedValue({ isFailure: false });

    await expect(notifyBookerOfCancellation(prisma, row, { sendEmail })).resolves.toBe('sent');

    expect(sendEmail).toHaveBeenCalledTimes(1);
    const mail = sendEmail.mock.calls[0]![0];
    expect(mail.to).toEqual([BOOKER]);
    expect(mail.replyTo).toBe(HOST_EMAIL);
    expect(mail.subject).toBe('Booking cancelled: Home visit');
    expect(mail.textBody).toContain('Bright & Clean has cancelled');
    expect(mail.textBody).toContain('Monday 1 March 2027, 10:00–10:45 (America/New_York)');
    expect(mail.textBody).not.toContain('Sofia');
  });

  it('sends nothing for an appointment made inside the app', async () => {
    const row = await appointment({
      status: 'CANCELLED',
      cancelledAt: new Date(),
      startTime: new Date('2027-03-04T15:00:00Z'),
      endTime: new Date('2027-03-04T15:45:00Z'),
    });
    const sendEmail = vi.fn();
    await expect(notifyBookerOfCancellation(prisma, row, { sendEmail })).resolves.toBe(
      'not-a-public-booking'
    );
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends nothing while the stored appointment is not cancelled', async () => {
    const row = await appointment({
      eventTypeId: EVENT,
      bookedVia: 'PUBLIC_LINK',
      bookerEmail: BOOKER,
      startTime: new Date('2027-03-02T15:00:00Z'),
      endTime: new Date('2027-03-02T15:45:00Z'),
    });
    const sendEmail = vi.fn();
    await expect(
      notifyBookerOfCancellation(prisma, { ...row, status: 'CANCELLED' }, { sendEmail })
    ).resolves.toBe('not-cancelled');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('reports a missing sender without throwing', async () => {
    const row = await appointment({
      status: 'CANCELLED',
      cancelledAt: new Date(),
      eventTypeId: EVENT,
      bookedVia: 'PUBLIC_LINK',
      bookerEmail: BOOKER,
      startTime: new Date('2027-03-03T15:00:00Z'),
      endTime: new Date('2027-03-03T15:45:00Z'),
    });
    await expect(notifyBookerOfCancellation(prisma, row, undefined)).resolves.toBe('no-sender');
  });
});
