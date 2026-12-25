/**
 * Tells the booker of a public booking that the business cancelled it.
 *
 * Bookings made on the public page have no attendee users, so the calendar-invite
 * cancellation reaches nobody; the booker's address is stored on the appointment
 * (`bookerEmail`, `bookedVia = PUBLIC_LINK`). This reads the stored appointment again through
 * the client it is given (the request's tenant-scoped client), sends only while it is
 * cancelled, and never throws for a missing sender. The cancel procedure calls it once, after
 * its own cancel succeeded; a second cancel is refused before it gets here.
 */
import type { PrismaClient } from '@intelliflow/db';
import { sendBookerCancellation } from './booking-email';

type CancellationReader = Pick<
  PrismaClient,
  'appointment' | 'eventType' | 'user' | 'tenant' | 'appointmentSettings'
>;

interface EmailSender {
  sendEmail: Parameters<typeof sendBookerCancellation>[0]['sendEmail'];
}

export interface CancelledAppointmentRef {
  id: string;
  tenantId: string;
  bookedVia?: string | null;
  bookerEmail?: string | null;
}

export type BookerCancellationOutcome =
  | 'sent'
  | 'not-sent'
  | 'not-a-public-booking'
  | 'not-cancelled'
  | 'no-sender';

export async function notifyBookerOfCancellation(
  db: CancellationReader,
  record: CancelledAppointmentRef,
  sender: EmailSender | undefined
): Promise<BookerCancellationOutcome> {
  if (record.bookedVia !== 'PUBLIC_LINK' || !record.bookerEmail) return 'not-a-public-booking';

  const stored = await db.appointment.findFirst({
    where: { id: record.id, tenantId: record.tenantId },
    select: {
      status: true,
      bookedVia: true,
      bookerEmail: true,
      startTime: true,
      endTime: true,
      timezone: true,
      eventTypeId: true,
      organizerId: true,
      title: true,
    },
  });
  if (!stored?.bookerEmail || stored.bookedVia !== 'PUBLIC_LINK') return 'not-a-public-booking';
  if (stored.status !== 'CANCELLED') return 'not-cancelled';
  if (!sender) {
    console.warn('[public-booking] Booking email was not sent', {
      kind: 'booker-cancellation',
      reason: 'no-sender',
    });
    return 'no-sender';
  }

  const [eventType, tenant, settings] = await Promise.all([
    stored.eventTypeId
      ? db.eventType.findFirst({
          where: { id: stored.eventTypeId, tenantId: record.tenantId },
          select: { name: true, hostUserId: true },
        })
      : null,
    db.tenant.findUnique({ where: { id: record.tenantId }, select: { name: true } }),
    db.appointmentSettings.findUnique({
      where: { tenantId: record.tenantId },
      select: { defaultTimezone: true },
    }),
  ]);
  const host = await db.user.findFirst({
    where: { id: eventType?.hostUserId ?? stored.organizerId, tenantId: record.tenantId },
    select: { email: true },
  });

  const sent = await sendBookerCancellation(sender, {
    firmName: tenant?.name ?? 'The business',
    eventName: eventType?.name ?? stored.title,
    startsAt: stored.startTime,
    endsAt: stored.endTime,
    timezone: stored.timezone ?? settings?.defaultTimezone ?? 'UTC',
    bookerEmail: stored.bookerEmail,
    hostEmail: host?.email || null,
  });
  return sent ? 'sent' : 'not-sent';
}
