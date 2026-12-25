/**
 * Tells the booker of a public booking that the business cancelled it.
 *
 * Bookings made on the public page have no attendee users, so the calendar-invite
 * cancellation reaches nobody; the booker's address is stored on the appointment
 * (`bookerEmail`, `bookedVia = PUBLIC_LINK`). This reads the stored appointment again, sends
 * only while it is cancelled and still ahead, and never throws for a missing sender. Callers
 * start it once, after their own cancel was stored, and do not wait for it: the cancel
 * procedure (a second cancel is refused before it gets here) and the Google Calendar pull.
 *
 * The reads run in one short transaction that first sets the appointment's workspace for that
 * transaction; the email is sent after it.
 * A booking email that is not sent is logged with a fixed reason and no personal data.
 */
import type { PrismaClient } from '@intelliflow/db';
import { tenantUserWhere } from '@intelliflow/db';
import { sendBookerCancellation, type BookingCancellationDetails } from './booking-email';

/** What the reads use inside their transaction. */
type CancellationTx = Pick<
  PrismaClient,
  '$executeRaw' | 'appointment' | 'eventType' | 'tenant' | 'appointmentSettings' | 'user'
>;

/** Any Prisma client: the request's client, or the shared client the calendar sync uses. */
interface CancellationDb {
  $transaction<T>(work: (tx: CancellationTx) => Promise<T>): Promise<T>;
}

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
  | 'in-the-past'
  | 'no-sender';

/** A public booking whose email is not sent, logged with its reason only. */
function logNotSent(reason: Exclude<BookerCancellationOutcome, 'sent' | 'not-sent'>): void {
  console.warn('[public-booking] Booking email was not sent', {
    kind: 'booker-cancellation',
    reason,
  });
}

type ReadResult =
  | { outcome: Exclude<BookerCancellationOutcome, 'sent' | 'not-sent' | 'no-sender'> }
  | { outcome: 'ready'; details: BookingCancellationDetails };

async function readCancellation(
  db: CancellationDb,
  record: CancelledAppointmentRef,
  now: Date
): Promise<ReadResult> {
  const { tenantId } = record;
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
    const stored = await tx.appointment.findFirst({
      where: { id: record.id, tenantId },
      select: {
        status: true,
        bookedVia: true,
        bookerEmail: true,
        startTime: true,
        endTime: true,
        timezone: true,
        eventTypeId: true,
        organizerId: true,
      },
    });
    if (!stored?.bookerEmail || stored.bookedVia !== 'PUBLIC_LINK') {
      return { outcome: 'not-a-public-booking' };
    }
    if (stored.status !== 'CANCELLED') return { outcome: 'not-cancelled' };
    if (stored.endTime.getTime() <= now.getTime()) return { outcome: 'in-the-past' };

    const eventType = stored.eventTypeId
      ? await tx.eventType.findFirst({
          where: { id: stored.eventTypeId, tenantId },
          select: { name: true, hostUserId: true },
        })
      : null;
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { name: true } });
    const settings = await tx.appointmentSettings.findUnique({
      where: { tenantId },
      select: { defaultTimezone: true },
    });
    // A host can be a member of this workspace with their home elsewhere.
    const host = await tx.user.findFirst({
      where: { id: eventType?.hostUserId ?? stored.organizerId, ...tenantUserWhere(tenantId, now) },
      select: { email: true },
    });

    return {
      outcome: 'ready',
      details: {
        firmName: tenant?.name || null,
        eventName: eventType?.name || null,
        startsAt: stored.startTime,
        endsAt: stored.endTime,
        timezone: stored.timezone ?? settings?.defaultTimezone ?? 'UTC',
        bookerEmail: stored.bookerEmail,
        hostEmail: host?.email || null,
      },
    };
  });
}

export async function notifyBookerOfCancellation(
  db: CancellationDb,
  record: CancelledAppointmentRef,
  sender: EmailSender | undefined,
  now: Date = new Date()
): Promise<BookerCancellationOutcome> {
  if (record.bookedVia !== 'PUBLIC_LINK' || !record.bookerEmail) return 'not-a-public-booking';

  const read = await readCancellation(db, record, now);
  if (read.outcome !== 'ready') {
    logNotSent(read.outcome);
    return read.outcome;
  }
  if (!sender) {
    logNotSent('no-sender');
    return 'no-sender';
  }
  const sent = await sendBookerCancellation(sender, read.details);
  return sent ? 'sent' : 'not-sent';
}
