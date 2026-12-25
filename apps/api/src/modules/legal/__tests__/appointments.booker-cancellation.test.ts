/**
 * When the business cancels an appointment that came from the public booking page, the booker
 * is told once: the cancel procedure hands the cancelled record to the booking-cancellation
 * notice, and only for a public booking with a booker email. A refused cancel (already
 * cancelled, completed) tells nobody.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { Result } from '@intelliflow/domain';
import { appointmentsRouter } from '../appointments.router';
import { prismaMock, createTestContext, TEST_UUIDS } from '../../../test/setup';
import { container } from '../../../container';

const notify = vi.hoisted(() => vi.fn());
vi.mock('../../calendar/booking-cancellation', () => ({
  notifyBookerOfCancellation: notify,
}));

vi.mock('../../../container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../container')>();
  return {
    ...actual,
    container: {
      ...actual.container,
      cancelAppointmentUseCase: { execute: vi.fn() },
      appointmentIcsHandler: { handleAppointmentCancelled: vi.fn() },
      reminderScheduler: { handleAppointmentCancelled: vi.fn() },
      adapters: { ...actual.container.adapters, eventBus: { publish: vi.fn() } },
    },
  };
});

const start = new Date('2026-11-02T10:00:00Z');
const record = {
  id: TEST_UUIDS.task1,
  title: 'Initial consultation',
  startTime: start,
  endTime: new Date(start.getTime() + 1_800_000),
  appointmentType: 'MEETING' as const,
  status: 'CANCELLED' as const,
  organizerId: TEST_UUIDS.user1,
  tenantId: TEST_UUIDS.tenant,
  bufferMinutesBefore: 0,
  bufferMinutesAfter: 0,
  cancelledAt: start,
  attendees: [],
  linkedCases: [],
  bookedVia: null as string | null,
  bookerEmail: null as string | null,
};

describe('appointments.cancel tells a public booker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    notify.mockResolvedValue('sent');
    vi.mocked(container.cancelAppointmentUseCase.execute).mockResolvedValue(
      Result.ok({ cancelledAt: start } as never)
    );
  });

  it('hands a cancelled public booking to the booker notice exactly once', async () => {
    const publicRecord = {
      ...record,
      bookedVia: 'PUBLIC_LINK',
      bookerEmail: 'ada@example.invalid',
    };
    prismaMock.appointment.findUnique.mockResolvedValue(publicRecord as never);
    const ctx = createTestContext();
    await appointmentsRouter.createCaller(ctx).cancel({ id: record.id, reason: 'Ill' });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(notify.mock.calls[0]![0]).toBe(ctx.prismaWithTenant);
    expect(notify.mock.calls[0]![1]).toEqual(publicRecord);
  });

  it('tells nobody for an appointment made inside the app', async () => {
    prismaMock.appointment.findUnique.mockResolvedValue(record as never);
    await appointmentsRouter.createCaller(createTestContext()).cancel({ id: record.id });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notify).not.toHaveBeenCalled();
  });

  it('tells nobody when the cancel is refused, so a second cancel sends nothing', async () => {
    vi.mocked(container.cancelAppointmentUseCase.execute).mockResolvedValue(
      Result.fail({
        code: 'VALIDATION_ERROR',
        message: 'Appointment is already CANCELLED',
      } as never)
    );
    await expect(
      appointmentsRouter.createCaller(createTestContext()).cancel({ id: record.id })
    ).rejects.toThrow(TRPCError);
    expect(notify).not.toHaveBeenCalled();
  });

  it('still answers the cancel when the notice fails', async () => {
    notify.mockRejectedValue(new Error('mail down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    prismaMock.appointment.findUnique.mockResolvedValue({
      ...record,
      bookedVia: 'PUBLIC_LINK',
      bookerEmail: 'ada@example.invalid',
    } as never);
    const result = await appointmentsRouter
      .createCaller(createTestContext())
      .cancel({ id: record.id });
    expect(result.status).toBe('CANCELLED');
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(JSON.stringify(error.mock.calls)).not.toContain('ada@example.invalid');
  });
});
