/**
 * Two cancels of the same appointment at the same moment, on a real Postgres: both read the
 * appointment while it is still scheduled, then both try to store the cancellation. Exactly
 * one of them changes the row, the other is told the appointment is already cancelled, and
 * the booker of the public booking gets exactly one email.
 *
 * Skips cleanly (with a visible reason) when DATABASE_URL is not set.
 */
import { randomBytes } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { PrismaAppointmentRepository } from '../../packages/adapters/src/repositories/PrismaAppointmentRepository';
import { CancelAppointmentUseCase } from '../../packages/application/src/usecases/scheduling/CancelAppointment';
import { notifyBookerOfCancellation } from '../../apps/api/src/modules/calendar/booking-cancellation';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
if (!DB_URL) console.log('Skipping concurrent-cancel integration test: DATABASE_URL not set');

const suffix = randomBytes(4).toString('hex');
const TENANT = `ccn-tenant-${suffix}`;
const HOST = `ccn-host-${suffix}`;
const BOOKER = `booker-${suffix}@example.invalid`;

/** A 45-minute slot some days ahead of today, so the booking is in the future whenever this runs. */
function slotAhead(days: number): { startTime: Date; endTime: Date } {
  const startTime = new Date(Date.now() + days * 24 * 60 * 60_000);
  startTime.setUTCHours(15, 0, 0, 0);
  return { startTime, endTime: new Date(startTime.getTime() + 45 * 60_000) };
}

/**
 * The repository, with every read of one appointment held until `parties` reads have
 * happened, so both cancels see the appointment still scheduled before either writes.
 */
function readTogether(repo: PrismaAppointmentRepository, parties: number) {
  let arrived = 0;
  let release: () => void = () => {};
  const allRead = new Promise<void>((resolve) => (release = resolve));
  const bind = (target: object, prop: string | symbol) => {
    const value = Reflect.get(target, prop);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  return new Proxy(repo, {
    get(target, prop) {
      if (prop !== 'forTenant') return bind(target, prop);
      return (tenantId: string) =>
        new Proxy(target.forTenant(tenantId), {
          get(scoped, scopedProp) {
            if (scopedProp !== 'findById') return bind(scoped, scopedProp);
            return async (...args: Parameters<typeof scoped.findById>) => {
              const found = await scoped.findById(...args);
              arrived += 1;
              if (arrived >= parties) release();
              await allRead;
              return found;
            };
          },
        });
    },
  });
}

describeDb('two simultaneous cancels (real database)', () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });
    await prisma.tenant.create({ data: { id: TENANT, name: 'Bright & Clean', slug: TENANT } });
    await prisma.user.create({
      data: { id: HOST, tenantId: TENANT, email: `host-${suffix}@example.invalid` },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.appointment.deleteMany({ where: { tenantId: TENANT } });
    await prisma.user.deleteMany({ where: { tenantId: TENANT } });
    await prisma.tenant.deleteMany({ where: { id: TENANT } });
    await prisma.$disconnect();
  });

  it('lets exactly one cancel change the row and sends the booker exactly one email', async () => {
    const row = await prisma.appointment.create({
      data: {
        title: 'Deep clean',
        ...slotAhead(30),
        organizerId: HOST,
        tenantId: TENANT,
        bookedVia: 'PUBLIC_LINK',
        bookerEmail: BOOKER,
      },
    });
    const useCase = new CancelAppointmentUseCase(
      readTogether(new PrismaAppointmentRepository(prisma as never), 2) as never
    );
    const sendEmail = vi.fn().mockResolvedValue({ isFailure: false });

    // What the cancel procedure does: the use case, then the booker notice on success only.
    const cancel = async (cancelledBy: string) => {
      const result = await useCase.execute({
        appointmentId: row.id,
        tenantId: TENANT,
        cancelledBy,
        reason: `cancelled by ${cancelledBy}`,
      });
      if (result.isSuccess) await notifyBookerOfCancellation(prisma, row, { sendEmail });
      return result;
    };
    const results = await Promise.all([cancel('first'), cancel('second')]);

    const succeeded = results.filter((r) => r.isSuccess);
    const refused = results.filter((r) => r.isFailure);
    expect(succeeded).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.error.code).toBe('APPOINTMENT_ALREADY_CANCELLED');
    expect(sendEmail).toHaveBeenCalledTimes(1);

    const stored = await prisma.appointment.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored.status).toBe('CANCELLED');
    expect(stored.cancelledAt).not.toBeNull();
    // The stored reason is the winner's, not a mix of both writes.
    const winner = results.indexOf(succeeded[0]!) === 0 ? 'first' : 'second';
    expect(stored.cancellationReason).toBe(`cancelled by ${winner}`);
  });

  it('refuses a later cancel of an appointment already cancelled', async () => {
    const row = await prisma.appointment.create({
      data: {
        title: 'Window clean',
        ...slotAhead(31),
        organizerId: HOST,
        tenantId: TENANT,
      },
    });
    const repo = new PrismaAppointmentRepository(prisma as never);
    const useCase = new CancelAppointmentUseCase(repo);
    const input = { appointmentId: row.id, tenantId: TENANT, cancelledBy: 'staff' };

    expect((await useCase.execute(input)).isSuccess).toBe(true);
    const again = await useCase.execute(input);
    expect(again.isFailure).toBe(true);
    expect(again.error.code).toBe('APPOINTMENT_ALREADY_CANCELLED');
  });
});
