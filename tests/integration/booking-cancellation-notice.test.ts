/**
 * The booker of a public booking hears about a cancellation by the business, read from the
 * stored appointment on a real Postgres: the booker email and `bookedVia` columns, the event
 * type name, the host's email (reply-to), the firm name and the appointment's own timezone.
 * Appointments made inside the app, not cancelled, or already over send nothing, and a host who
 * is a member of the workspace with their home elsewhere still becomes the reply-to.
 *
 * Skips cleanly (with a visible reason) when DATABASE_URL is not set.
 */
import { randomBytes } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { notifyBookerOfCancellation } from '../../apps/api/src/modules/calendar/booking-cancellation';
import { createTenantScopedPrisma } from '../../apps/api/src/security/tenant-context';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
if (!DB_URL) console.log('Skipping booking-cancellation integration test: DATABASE_URL not set');

const suffix = randomBytes(4).toString('hex');
const TENANT = `bcn-tenant-${suffix}`;
const HOST = `bcn-host-${suffix}`;
const EVENT = `bcn-event-${suffix}`;
const BOOKER = `booker-${suffix}@example.invalid`;
const HOST_EMAIL = `host-${suffix}@example.invalid`;
const HOME = `bcn-home-${suffix}`;
const MEMBER = `bcn-member-${suffix}`;
const MEMBER_EMAIL = `member-${suffix}@example.invalid`;
const MEMBER_EVENT = `bcn-member-event-${suffix}`;
const START = new Date('2027-03-01T15:00:00Z');
const END = new Date('2027-03-01T15:45:00Z');
/** The time each send is judged at: before every booking here, whatever today's date is. */
const BEFORE = new Date('2027-02-01T09:00:00Z');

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
    // A host whose home is another workspace, and a member of this one.
    await prisma.tenant.create({ data: { id: HOME, name: 'Home firm', slug: HOME } });
    await prisma.user.create({ data: { id: MEMBER, tenantId: HOME, email: MEMBER_EMAIL } });
    await prisma.tenantMembership.create({
      data: { userId: MEMBER, tenantId: TENANT, source: 'OWNER_INVITE' },
    });
    await prisma.eventType.create({
      data: {
        id: MEMBER_EVENT,
        tenantId: TENANT,
        name: 'Office visit',
        slug: `office-visit-${suffix}`,
        hostUserId: MEMBER,
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.appointment.deleteMany({ where: { tenantId: TENANT } });
    await prisma.eventType.deleteMany({ where: { tenantId: TENANT } });
    await prisma.tenantMembership.deleteMany({ where: { tenantId: TENANT } });
    await prisma.user.deleteMany({ where: { tenantId: { in: [TENANT, HOME] } } });
    await prisma.tenant.deleteMany({ where: { id: { in: [TENANT, HOME] } } });
    await prisma.$disconnect();
  });

  it('makes a member host whose home is another workspace the reply-to', async () => {
    const row = await appointment({
      status: 'CANCELLED',
      cancelledAt: new Date(),
      eventTypeId: MEMBER_EVENT,
      organizerId: MEMBER,
      bookedVia: 'PUBLIC_LINK',
      bookerEmail: BOOKER,
      startTime: new Date('2027-03-05T15:00:00Z'),
      endTime: new Date('2027-03-05T15:45:00Z'),
    });
    const sendEmail = vi.fn().mockResolvedValue({ isFailure: false });
    await expect(notifyBookerOfCancellation(prisma, row, { sendEmail }, BEFORE)).resolves.toBe(
      'sent'
    );
    expect(sendEmail.mock.calls[0]![0].replyTo).toBe(MEMBER_EMAIL);
  });

  it('says "your booking" rather than the appointment title when there is no event type', async () => {
    const row = await appointment({
      title: 'Deep clean with Sofia Marchetti',
      status: 'CANCELLED',
      cancelledAt: new Date(),
      bookedVia: 'PUBLIC_LINK',
      bookerEmail: BOOKER,
      startTime: new Date('2027-03-06T15:00:00Z'),
      endTime: new Date('2027-03-06T15:45:00Z'),
    });
    const sendEmail = vi.fn().mockResolvedValue({ isFailure: false });
    await expect(notifyBookerOfCancellation(prisma, row, { sendEmail }, BEFORE)).resolves.toBe(
      'sent'
    );
    const mail = sendEmail.mock.calls[0]![0];
    expect(mail.subject).toBe('Your booking was cancelled');
    expect(mail.textBody).toContain('Bright & Clean has cancelled your booking.');
    expect(JSON.stringify(mail)).not.toContain('Sofia');
  });

  it('sends nothing for a booking whose time has passed, and logs the reason only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const row = await appointment({
      status: 'CANCELLED',
      cancelledAt: new Date(),
      eventTypeId: EVENT,
      bookedVia: 'PUBLIC_LINK',
      bookerEmail: BOOKER,
      startTime: new Date('2027-03-07T15:00:00Z'),
      endTime: new Date('2027-03-07T15:45:00Z'),
    });
    const sendEmail = vi.fn();
    const later = new Date('2027-03-07T16:00:00Z');
    await expect(notifyBookerOfCancellation(prisma, row, { sendEmail }, later)).resolves.toBe(
      'in-the-past'
    );
    expect(sendEmail).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[public-booking] Booking email was not sent', {
      kind: 'booker-cancellation',
      reason: 'in-the-past',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(BOOKER);
    warn.mockRestore();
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

    await expect(notifyBookerOfCancellation(prisma, row, { sendEmail }, BEFORE)).resolves.toBe(
      'sent'
    );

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
    await expect(notifyBookerOfCancellation(prisma, row, { sendEmail }, BEFORE)).resolves.toBe(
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
      notifyBookerOfCancellation(prisma, { ...row, status: 'CANCELLED' }, { sendEmail }, BEFORE)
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
    await expect(notifyBookerOfCancellation(prisma, row, undefined, BEFORE)).resolves.toBe(
      'no-sender'
    );
  });
});

describeDb('notifyBookerOfCancellation through the request client (real database)', () => {
  // Workspace ids in the format the request client accepts.
  const WORKSPACE = `c${randomBytes(12).toString('hex')}`;
  const OTHER = `c${randomBytes(12).toString('hex')}`;
  const SCOPED_HOST = `bcn-scoped-host-${suffix}`;
  const SCOPED_HOST_EMAIL = `scoped-host-${suffix}@example.invalid`;
  const SCOPED_EVENT = `bcn-scoped-event-${suffix}`;
  let base: PrismaClient;
  // One connection, shared by every request client below, as the role the API connects with.
  let single: any;

  function requestClient(tenantId: string) {
    // The real workspace-scoped client, not the shortcut it takes under the test runner.
    vi.stubEnv('VITEST', 'false');
    vi.stubEnv('NODE_ENV', 'development');
    try {
      return createTenantScopedPrisma(single, {
        tenantId,
        tenantType: 'organization',
        userId: SCOPED_HOST,
        role: 'ADMIN',
        canAccessAllTenantData: false,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  }

  beforeAll(async () => {
    base = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });
    for (const id of [WORKSPACE, OTHER]) {
      await base.tenant.create({ data: { id, name: `Scoped ${id.slice(-4)}`, slug: id } });
    }
    await base.user.create({
      data: { id: SCOPED_HOST, tenantId: WORKSPACE, email: SCOPED_HOST_EMAIL },
    });
    await base.eventType.create({
      data: {
        id: SCOPED_EVENT,
        tenantId: WORKSPACE,
        name: 'Garden visit',
        slug: `garden-visit-${suffix}`,
        hostUserId: SCOPED_HOST,
      },
    });
    single = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL!, max: 1 }) });
  });

  afterAll(async () => {
    if (single) {
      await single.$executeRawUnsafe('RESET app.current_tenant_id');
      await single.$disconnect();
    }
    if (!base) return;
    await base.appointment.deleteMany({ where: { tenantId: { in: [WORKSPACE, OTHER] } } });
    await base.eventType.deleteMany({ where: { tenantId: WORKSPACE } });
    await base.user.deleteMany({ where: { tenantId: WORKSPACE } });
    await base.tenant.deleteMany({ where: { id: { in: [WORKSPACE, OTHER] } } });
    await base.$disconnect();
  });

  it('sends the notice through the workspace-scoped client the cancel procedure uses', async () => {
    const row = await base.appointment.create({
      data: {
        title: 'Garden visit',
        startTime: new Date('2027-05-03T09:00:00Z'),
        endTime: new Date('2027-05-03T10:00:00Z'),
        organizerId: SCOPED_HOST,
        tenantId: WORKSPACE,
        timezone: 'Europe/London',
        status: 'CANCELLED',
        cancelledAt: new Date(),
        eventTypeId: SCOPED_EVENT,
        bookedVia: 'PUBLIC_LINK',
        bookerEmail: BOOKER,
      },
    });
    const request = requestClient(WORKSPACE);
    // The cancel procedure reads the appointment through this client before starting the notice.
    await request.appointment.findUnique({ where: { id: row.id } });
    // Another workspace's request then runs on the same connection.
    await requestClient(OTHER).appointment.count({ where: { tenantId: OTHER } });
    const sendEmail = vi.fn().mockResolvedValue({ isFailure: false });

    await expect(notifyBookerOfCancellation(request, row, { sendEmail }, BEFORE)).resolves.toBe(
      'sent'
    );

    expect(sendEmail).toHaveBeenCalledTimes(1);
    const mail = sendEmail.mock.calls[0]![0];
    expect(mail.to).toEqual([BOOKER]);
    expect(mail.replyTo).toBe(SCOPED_HOST_EMAIL);
    expect(mail.subject).toBe('Booking cancelled: Garden visit');
    expect(mail.textBody).toContain('has cancelled your Garden visit.');
  });
});
