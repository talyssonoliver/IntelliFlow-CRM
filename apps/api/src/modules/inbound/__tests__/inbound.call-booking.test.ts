/**
 * Inbound Router — logCallBooking tests.
 *
 * Covers:
 *  - 401 when bearer missing or wrong
 *  - 500 when PORTAL_INTERNAL_SECRET / LEANGENCY_TENANT_ID / LEANGENCY_SYSTEM_USER_ID unset
 *  - New email → creates lead + appointment + task + activity (leadCreated: true)
 *  - Known email → dedupes lead (leadCreated: false) but still creates appointment/task/activity
 *  - Idempotent retry — same submissionId returns existing ids (leadCreated: false)
 *  - The same booking sent again adds nothing, or only what an earlier failure left out
 *  - A meeting or task that cannot be saved fails the call, so the booking is sent again
 *  - Invalid callDate/callTime → 400 BAD_REQUEST
 */

import { taskIdSchema } from '@intelliflow/validators';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// The lead AI enqueue (scoring, qualification, next best action) is detached and reads the
// lead itself; it is asserted in its own tests and must not consume this file's prisma mocks.
vi.mock('../../lead/lead-scoring-enqueue', () => ({
  enqueueLeadAiById: vi.fn(async () => undefined),
}));

import { inboundRouter } from '../inbound.router';
import { bookingIds } from '../enquiry-intake';
import { createTestContext, prismaMock, mockServices } from '../../../test/setup';

const TENANT_ID = '00000000-0000-4000-8000-000000000900';
const SYSTEM_USER_ID = '00000000-0000-4000-8000-000000000901';
// Test-only constant — clearly labelled so the repo-policy pre-commit
// hook does not flag it as a real key. Length must be >= 16 to satisfy
// the inbound router's PORTAL_INTERNAL_SECRET min-length check.
const SECRET = 'test-bearer-do-not-use-in-production';

function headersWith(value: string | undefined): Headers {
  const h = new Headers();
  if (value !== undefined) h.set('Authorization', value);
  return h;
}

function buildCtx(authHeader: string | undefined) {
  return createTestContext({
    req: { headers: headersWith(authHeader) } as unknown as Request,
  });
}

const BASE_BOOKING_INPUT = {
  submissionId: 'booking_xyz_001',
  email: 'jane@acme.example',
  firstName: 'Jane',
  lastName: 'Doe',
  company: 'Acme Studios',
  phone: '+44 20 7946 0000',
  website: 'https://acme.example',
  location: 'London, UK',
  callDate: '2026-07-15',
  callTime: '10:00',
  durationMinutes: 30,
  notes: 'Looking forward to the call.',
};

const LEAD_ID = 'lead_booking_test_1';
const APPOINTMENT_ID = 'appt_booking_test_1';
const TASK_ID = 'task_booking_test_1';
const BOOKED = bookingIds(TENANT_ID, BASE_BOOKING_INPUT.submissionId);

describe('inboundRouter — logCallBooking', () => {
  beforeEach(() => {
    vi.stubEnv('PORTAL_INTERNAL_SECRET', SECRET);
    vi.stubEnv('LEANGENCY_TENANT_ID', TENANT_ID);
    vi.stubEnv('LEANGENCY_SYSTEM_USER_ID', SYSTEM_USER_ID);
    // No event waiting unless a test says so, so the reply timer stays out of the way.
    prismaMock.domainEvent.createMany.mockResolvedValue({ count: 1 });
    prismaMock.domainEvent.findFirst.mockResolvedValue(null);
    prismaMock.appointment.createMany.mockResolvedValue({ count: 1 });
    // The calls below are still to come on this day.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-01T09:00:00Z'));
  });

  afterEach(() => vi.useRealTimers());

  // ── inbox event: one per booking ───────────────────────────────────────────

  it('stores the inbox event before the lead, and a replay keeps one event and one reply task', async () => {
    const eventId = `inbox:${TENANT_ID}:website:${BASE_BOOKING_INPUT.submissionId}`;
    const events = new Map<string, string>();
    const taskIds = new Set<string>();
    const bookedAt = new Date(Date.now() - 60_000).toISOString();
    prismaMock.domainEvent.createMany.mockImplementation((async (args: {
      data: { id: string; status: string };
      skipDuplicates?: boolean;
    }) => {
      expect(args.skipDuplicates).toBe(true);
      if (events.has(args.data.id)) return { count: 0 };
      events.set(args.data.id, args.data.status);
      return { count: 1 };
    }) as never);
    prismaMock.domainEvent.findFirst.mockImplementation((async () =>
      events.get(eventId) === 'PROCESSING' ? { occurredAt: new Date(bookedAt) } : null) as never);
    prismaMock.domainEvent.updateMany.mockImplementation((async (args: {
      data: { status?: string };
    }) => {
      if (args.data.status) events.set(eventId, args.data.status);
      return { count: 1 };
    }) as never);
    prismaMock.task.createMany.mockImplementation((async (args: {
      data: { id: string; title: string };
    }) => {
      if (args.data.title === 'Reply to website enquiry') taskIds.add(args.data.id);
      return { count: 1 };
    }) as never);
    prismaMock.lead.findFirst.mockResolvedValue({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: BOOKED.meeting } as never);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.logCallBooking({ ...BASE_BOOKING_INPUT, receivedAt: bookedAt });
    await caller.logCallBooking({ ...BASE_BOOKING_INPUT, receivedAt: bookedAt });

    expect([...events]).toEqual([[eventId, 'PROCESSED']]);
    expect(taskIds.size).toBe(1);
    const stored = prismaMock.domainEvent.createMany.mock.calls[0]![0]!.data as {
      occurredAt: Date;
    };
    expect(stored.occurredAt.toISOString()).toBe(bookedAt);
  });

  it('leaves the event waiting when the lead cannot be saved', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: true,
      error: { message: 'domain rule' },
    });
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.logCallBooking(BASE_BOOKING_INPUT)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(prismaMock.domainEvent.createMany).toHaveBeenCalledOnce();
    expect(prismaMock.domainEvent.updateMany).not.toHaveBeenCalled();
  });

  // ── auth / env guards ──────────────────────────────────────────────────────

  it('returns 401 when Authorization header is missing', async () => {
    const caller = inboundRouter.createCaller(buildCtx(undefined) as never);
    await expect(caller.logCallBooking(BASE_BOOKING_INPUT)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('returns 401 when bearer token does not match', async () => {
    const caller = inboundRouter.createCaller(buildCtx('Bearer wrong-token') as never);
    await expect(caller.logCallBooking(BASE_BOOKING_INPUT)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('returns 500 when PORTAL_INTERNAL_SECRET is unset', async () => {
    vi.stubEnv('PORTAL_INTERNAL_SECRET', '');
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.logCallBooking(BASE_BOOKING_INPUT)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('returns 500 when LEANGENCY_TENANT_ID is unset', async () => {
    vi.stubEnv('LEANGENCY_TENANT_ID', '');
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.logCallBooking(BASE_BOOKING_INPUT)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('returns 500 when LEANGENCY_SYSTEM_USER_ID is unset', async () => {
    vi.stubEnv('LEANGENCY_SYSTEM_USER_ID', '');
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.logCallBooking(BASE_BOOKING_INPUT)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  // ── new email — creates lead + artifacts ──────────────────────────────────

  it('creates lead + appointment + task + activity for a new email', async () => {
    // Lead dedup: not found by email
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    // Lead create succeeds
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: LEAD_ID } },
    });
    // Idempotency check: no existing appointment
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    // Appointment create
    prismaMock.appointment.createMany.mockResolvedValueOnce({ count: 1 });
    // Task create
    prismaMock.task.createMany.mockResolvedValueOnce({ count: 1 });
    // LeadActivity create
    prismaMock.leadActivity.createMany.mockResolvedValueOnce({ count: 1 });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result).toEqual({
      leadId: LEAD_ID,
      tenantId: TENANT_ID,
      submissionId: BASE_BOOKING_INPUT.submissionId,
      leadCreated: true,
      appointmentId: BOOKED.meeting,
      taskId: BOOKED.callTask,
    });

    // Verify lead was created with correct tags
    const createLeadCall = (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(createLeadCall).toMatchObject({
      email: BASE_BOOKING_INPUT.email,
      firstName: 'Jane',
      lastName: 'Doe',
      company: 'Acme Studios',
      source: 'WEBSITE',
      ownerId: SYSTEM_USER_ID,
      tenantId: TENANT_ID,
    });
    expect(createLeadCall.tags).toEqual(
      expect.arrayContaining([
        'portal-discover',
        'portal-call-booking',
        `booking:${BASE_BOOKING_INPUT.submissionId}`,
      ])
    );

    // Verify appointment was created with idempotency key
    expect(prismaMock.appointment.createMany).toHaveBeenCalledOnce();
    const apptData = prismaMock.appointment.createMany.mock.calls[0]![0]!.data as Record<
      string,
      unknown
    >;
    expect(apptData.externalCalendarId).toBe(`booking:${BASE_BOOKING_INPUT.submissionId}`);
    expect(apptData.tenantId).toBe(TENANT_ID);
    expect(apptData.organizerId).toBe(SYSTEM_USER_ID);
    expect(apptData.appointmentType).toBe('CALL');

    // Verify task was created linked to the lead
    expect(prismaMock.task.createMany).toHaveBeenCalledOnce();
    const taskData = prismaMock.task.createMany.mock.calls[0]![0]!.data as Record<string, unknown>;
    expect(taskData.leadId).toBe(LEAD_ID);
    expect(taskData.tenantId).toBe(TENANT_ID);
    expect(taskData.ownerId).toBe(SYSTEM_USER_ID);
    expect(taskData.priority).toBe('HIGH');
    expect(taskData.status).toBe('PENDING');

    // Verify LeadActivity was created
    expect(prismaMock.leadActivity.createMany).toHaveBeenCalledOnce();
    const actData = prismaMock.leadActivity.createMany.mock.calls[0]![0]!.data as Record<
      string,
      unknown
    >;
    expect(actData.leadId).toBe(LEAD_ID);
    expect(actData.tenantId).toBe(TENANT_ID);
    expect(actData.type).toBe('MEETING');
    expect(actData.metadata).toMatchObject({
      source: 'discovery-call-booking',
      submissionId: BASE_BOOKING_INPUT.submissionId,
    });
  });

  it('asks the owner to rebook a call that reached us late, and books nothing in the past', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: LEAD_ID } },
    });
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    prismaMock.task.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.leadActivity.createMany.mockResolvedValueOnce({ count: 1 });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking({ ...BASE_BOOKING_INPUT, callDate: '2026-06-01' });

    expect(prismaMock.appointment.createMany).not.toHaveBeenCalled();
    const task = prismaMock.task.createMany.mock.calls[0]![0]!.data as {
      id: string;
      title: string;
      description: string;
      dueDate: Date;
    };
    expect(result).toMatchObject({ appointmentId: null, taskId: task.id });
    expect(taskIdSchema.safeParse(task.id).success).toBe(true);
    expect(task.title).toContain('Rebook discovery call');
    expect(task.description).toContain('booked for 2026-06-01 at 10:00 UTC but reached us late');
    expect(task.dueDate).toEqual(new Date());
    expect(prismaMock.notification.createMany.mock.calls[0]![0]!.data).toMatchObject({
      id: task.id,
      sourceId: LEAD_ID,
      body: expect.stringContaining('the booking reached us late'),
    });
  });

  it('asks once per late booking: a retry finds its own task, another booking gets its own', async () => {
    const stored = new Set<string>();
    prismaMock.task.createMany.mockImplementation((async (args: {
      data: { id: string };
      skipDuplicates?: boolean;
    }) => {
      expect(args.skipDuplicates).toBe(true);
      if (stored.has(args.data.id)) return { count: 0 };
      stored.add(args.data.id);
      return { count: 1 };
    }) as never);
    prismaMock.lead.findFirst.mockResolvedValue({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValue(null);
    prismaMock.leadActivity.createMany.mockResolvedValue({ count: 1 });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const late = { ...BASE_BOOKING_INPUT, callDate: '2026-06-01' };
    const first = await caller.logCallBooking(late);
    const retry = await caller.logCallBooking(late);
    // Same person, same name, same slot, but a booking of its own.
    const other = await caller.logCallBooking({ ...late, submissionId: 'booking_xyz_002' });

    expect(retry.taskId).toBe(first.taskId);
    expect(other.taskId).not.toBe(first.taskId);
    expect(stored).toEqual(new Set([first.taskId, other.taskId]));
    // The retry adds no second entry to the lead's history.
    const history = prismaMock.leadActivity.createMany.mock.calls.map(([args]) => {
      expect(args!.skipDuplicates).toBe(true);
      return (args!.data as { id: string }).id;
    });
    expect(history[1]).toBe(history[0]);
    expect(new Set(history).size).toBe(2);
  });

  it('fails a late booking whose task cannot be saved, so that it is sent again', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    prismaMock.task.createMany.mockRejectedValueOnce(new Error('DB error'));

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(
      caller.logCallBooking({ ...BASE_BOOKING_INPUT, callDate: '2026-06-01' })
    ).rejects.toThrow();
    expect(prismaMock.leadActivity.createMany).not.toHaveBeenCalled();
  });

  it('books the call when the phone cannot be read, and notes the phone on the lead', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    vi.mocked(mockServices.lead.createLead).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: LEAD_ID } },
    } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking({ ...BASE_BOOKING_INPUT, phone: '7700900000' });

    expect(result).toMatchObject({ leadId: LEAD_ID, appointmentId: BOOKED.meeting });
    expect(vi.mocked(mockServices.lead.createLead).mock.calls[0][0].phone).toBeUndefined();
    expect(prismaMock.leadActivity.createMany).toHaveBeenCalledWith({
      skipDuplicates: true,
      data: expect.objectContaining({
        title: 'Phone number to check',
        tenantId: TENANT_ID,
        description: expect.stringContaining('7700900000'),
      }),
    });
  });

  it.each([
    [
      'a retry of the booking that made the lead',
      [`booking:${BASE_BOOKING_INPUT.submissionId}`],
      1,
    ],
    ['a lead that was there before', ['customer'], 0],
  ])('with an unread phone, %s', async (_name, tags, notes) => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID, phone: null, tags } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.logCallBooking({ ...BASE_BOOKING_INPUT, phone: '7700900000' });
    // The one lookup by email found the lead; nothing else read a lead.
    expect(prismaMock.lead.findFirst).toHaveBeenCalledOnce();

    const written = prismaMock.leadActivity.createMany.mock.calls.filter(
      ([args]) => (args?.data as { title: string }).title === 'Phone number to check'
    );
    expect(written).toHaveLength(notes);
  });

  // ── known email — dedupes lead, still attaches artifacts ──────────────────

  it('dedupes lead (leadCreated: false) but still creates appointment/task for known email', async () => {
    // Lead found by email
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    // Idempotency check: no existing appointment
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    // Appointment create
    prismaMock.appointment.createMany.mockResolvedValueOnce({ count: 1 });
    // Task create
    prismaMock.task.createMany.mockResolvedValueOnce({ count: 1 });
    // LeadActivity create
    prismaMock.leadActivity.createMany.mockResolvedValueOnce({ count: 1 });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result).toMatchObject({
      leadId: LEAD_ID,
      leadCreated: false,
      appointmentId: BOOKED.meeting,
      taskId: BOOKED.callTask,
    });

    // Lead service must NOT have been called (we found the lead directly)
    expect(mockServices.lead.createLead).not.toHaveBeenCalled();
    expect(prismaMock.appointment.createMany).toHaveBeenCalledOnce();
    expect(prismaMock.task.createMany).toHaveBeenCalledOnce();
    expect(prismaMock.leadActivity.createMany).toHaveBeenCalledOnce();
  });

  // ── idempotent retry ───────────────────────────────────────────────────────

  it('returns a booking stored before its ids were derived, and creates nothing', async () => {
    // Lead found by email
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    // Idempotency: appointment already exists
    prismaMock.appointment.findFirst.mockResolvedValueOnce({ id: APPOINTMENT_ID } as never);
    // Task lookup for companion task
    prismaMock.task.findFirst.mockResolvedValueOnce({ id: TASK_ID } as never);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result).toEqual({
      leadId: LEAD_ID,
      tenantId: TENANT_ID,
      submissionId: BASE_BOOKING_INPUT.submissionId,
      leadCreated: false,
      appointmentId: APPOINTMENT_ID,
      taskId: TASK_ID,
    });

    // Must NOT create anything on retry
    expect(mockServices.lead.createLead).not.toHaveBeenCalled();
    expect(prismaMock.appointment.createMany).not.toHaveBeenCalled();
    expect(prismaMock.task.createMany).not.toHaveBeenCalled();
    expect(prismaMock.leadActivity.createMany).not.toHaveBeenCalled();
  });

  it('a send after a failure adds what is missing and keeps the meeting it already has', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce({ id: BOOKED.meeting } as never);
    // The slot has passed since: it was booked on time, so there is nothing to rebook.
    vi.setSystemTime(new Date('2026-07-16T09:00:00Z'));

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result).toMatchObject({ appointmentId: BOOKED.meeting, taskId: BOOKED.callTask });
    const [args] = prismaMock.task.createMany.mock.calls[0]!;
    expect(args).toMatchObject({ skipDuplicates: true, data: { id: BOOKED.callTask } });
    expect((args!.data as { title: string }).title).toMatch(/^Discovery call/);
    expect(prismaMock.appointment.createMany.mock.calls[0]![0]).toMatchObject({
      skipDuplicates: true,
      data: { id: BOOKED.meeting },
    });
  });

  // ── a meeting that cannot be saved ─────────────────────────────────────────

  it('fails a booking whose meeting cannot be saved, so that it is sent again', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    prismaMock.appointment.createMany.mockRejectedValueOnce(new Error('DB error'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.logCallBooking(BASE_BOOKING_INPUT)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'The booking could not be saved. Send it again.',
    });
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
    // The owner still has the call on the list, whenever the next send comes.
    expect(prismaMock.task.createMany.mock.calls[0]![0]!.data).toMatchObject({
      id: BOOKED.callTask,
    });
    expect(prismaMock.leadActivity.createMany).not.toHaveBeenCalled();
  });

  it('reports no meeting when the slot was refused, and keeps the call task', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValue(null);
    prismaMock.appointment.createMany.mockResolvedValueOnce({ count: 0 });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result).toMatchObject({
      appointmentId: null,
      noMeeting: 'slot_taken',
      taskId: BOOKED.callTask,
    });
    const change = prismaMock.task.updateMany.mock.calls[0]![0]!;
    expect(change.where).toMatchObject({ tenantId: TENANT_ID, id: BOOKED.callTask });
    expect(change.data.title).toBe('Call without a meeting, slot taken — Jane Doe');
    expect(change.data.description).toContain('2026-07-15 at 10:00 UTC');
    // Due at once, not at the time of the call.
    expect(change.data.dueDate).toEqual(new Date('2026-07-01T09:00:00Z'));
    expect(prismaMock.notification.createMany.mock.calls[0]![0]).toMatchObject({
      skipDuplicates: true,
      data: {
        id: BOOKED.callTask,
        tenantId: TENANT_ID,
        recipientId: SYSTEM_USER_ID,
        subject: 'Booked call without a meeting — Jane Doe',
        // Erasing a customer's data finds staff alerts by the lead.
        sourceId: LEAD_ID,
      },
    });
    const history = prismaMock.leadActivity.createMany.mock.calls[0]![0]!.data as {
      title: string;
      metadata: object;
    };
    expect(history.title).toBe('Call requested, slot taken — Jane Doe');
    expect(history.metadata).toMatchObject({ noMeeting: 'slot_taken' });
    expect(history.metadata).not.toHaveProperty('appointmentId');
    expect(warned).toHaveBeenCalledOnce();
    warned.mockRestore();
  });

  it.each(['2026-07-01T09:00:00Z', '2026-07-16T09:00:00Z'])(
    'repeats that the slot was taken, whatever has changed since (%s)',
    async (now) => {
      prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
      prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
      prismaMock.task.findFirst.mockResolvedValue({ id: BOOKED.callTask } as never);
      prismaMock.leadActivity.findFirst.mockResolvedValueOnce({
        metadata: { noMeeting: 'slot_taken' },
      } as never);
      vi.setSystemTime(new Date(now));

      const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
      const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

      expect(result).toMatchObject({
        appointmentId: null,
        noMeeting: 'slot_taken',
        taskId: BOOKED.callTask,
      });
      expect(prismaMock.appointment.createMany).not.toHaveBeenCalled();
    }
  );

  it('a send after the slot has passed does not ask to rebook a call that has its task', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    prismaMock.task.findFirst.mockResolvedValueOnce({ id: BOOKED.callTask } as never);
    vi.setSystemTime(new Date('2026-07-16T09:00:00Z'));

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result).toMatchObject({
      appointmentId: null,
      noMeeting: 'late',
      taskId: BOOKED.callTask,
    });
    expect(prismaMock.appointment.createMany).not.toHaveBeenCalled();
  });

  it('answers a refused slot also when the alert to the owner cannot be saved', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValue(null);
    prismaMock.appointment.createMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.notification.createMany.mockRejectedValueOnce(new Error('DB error'));

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result).toMatchObject({ appointmentId: null, noMeeting: 'slot_taken' });
    warned.mockRestore();
  });

  it('sends no alert for a call that has its meeting', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result.appointmentId).toBe(BOOKED.meeting);
    expect(result).not.toHaveProperty('noMeeting');
    expect(prismaMock.notification.createMany).not.toHaveBeenCalled();
  });

  // ── invalid callDate/callTime ──────────────────────────────────────────────

  it('returns 400 for an invalid callDate/callTime', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(
      caller.logCallBooking({ ...BASE_BOOKING_INPUT, callDate: 'not-a-date', callTime: 'xx:yy' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  // ── extraTags are attached to the lead ────────────────────────────────────

  it('passes extraTags through to the lead tags', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: LEAD_ID } },
    });
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    prismaMock.appointment.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.task.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.leadActivity.createMany.mockResolvedValueOnce({ count: 1 });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.logCallBooking({
      ...BASE_BOOKING_INPUT,
      extraTags: ['campaign:summer-2026', 'vip'],
    });

    const call = (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.tags).toEqual(
      expect.arrayContaining(['campaign:summer-2026', 'vip', 'portal-call-booking'])
    );
  });

  // ── upsertLeadByEmail — createLead failure branches ───────────────────────

  it('dedupes via a race re-lookup when createLead reports the email already exists', async () => {
    // First email lookup misses, so we attempt to create…
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    // …createLead loses a race and reports a duplicate…
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: true,
      error: { message: 'Lead with this email already exists' },
    });
    // …and the re-lookup finds the lead the winner created.
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    prismaMock.appointment.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.task.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.leadActivity.createMany.mockResolvedValueOnce({ count: 1 });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result).toMatchObject({ leadId: LEAD_ID, leadCreated: false });
    expect(prismaMock.appointment.createMany).toHaveBeenCalledOnce();
  });

  it('throws BAD_REQUEST when createLead fails for a non-duplicate reason', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: true,
      error: { message: 'Invalid lead data' },
    });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.logCallBooking(BASE_BOOKING_INPUT)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    // No artifacts attempted when the lead upsert fails outright.
    expect(prismaMock.appointment.createMany).not.toHaveBeenCalled();
  });

  // ── task / activity create failures ───────────────────────────────────────

  it('fails a booking whose task cannot be saved, so that it is sent again', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    prismaMock.appointment.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.task.createMany.mockRejectedValueOnce(new Error('DB error'));

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.logCallBooking(BASE_BOOKING_INPUT)).rejects.toThrow();
  });

  it('still succeeds when leadActivity create fails (best-effort)', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    prismaMock.appointment.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.task.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.leadActivity.createMany.mockRejectedValueOnce(new Error('DB error'));

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result).toMatchObject({
      appointmentId: BOOKED.meeting,
      taskId: BOOKED.callTask,
      leadCreated: false,
    });
  });

  // ── optional fields omitted — display-name + duration defaults ─────────────

  it('falls back to the email for the display name and defaults duration when optionals are omitted', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: LEAD_ID } },
    });
    prismaMock.appointment.findFirst.mockResolvedValueOnce(null);
    prismaMock.appointment.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.task.createMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.leadActivity.createMany.mockResolvedValueOnce({ count: 1 });

    // No firstName/lastName/notes/durationMinutes.
    const minimal = {
      submissionId: 'booking_minimal_001',
      email: 'no-name@acme.example',
      callDate: '2026-07-16',
      callTime: '11:30',
    };

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(minimal);

    expect(result).toMatchObject({ leadId: LEAD_ID, leadCreated: true });

    const apptData = prismaMock.appointment.createMany.mock.calls[0]![0]!.data as Record<
      string,
      unknown
    >;
    expect(apptData.title).toBe('Discovery call — no-name@acme.example');
    expect(apptData.description).toBeNull();

    const { metadata: actMeta } = prismaMock.leadActivity.createMany.mock.calls[0]![0]!.data as {
      metadata: Record<string, unknown>;
    };
    expect(actMeta.durationMinutes).toBe(30);
    expect(actMeta.notes).toBeUndefined();
  });

  // ── idempotent retry — companion task not found ───────────────────────────

  it('idempotent retry returns taskId: null when no companion task is found', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: LEAD_ID } as never);
    prismaMock.appointment.findFirst.mockResolvedValueOnce({ id: APPOINTMENT_ID } as never);
    prismaMock.task.findFirst.mockResolvedValueOnce(null);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.logCallBooking(BASE_BOOKING_INPUT);

    expect(result).toMatchObject({
      appointmentId: APPOINTMENT_ID,
      taskId: null,
      leadCreated: false,
    });
    expect(prismaMock.appointment.createMany).not.toHaveBeenCalled();
  });
});
