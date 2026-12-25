/**
 * One inbox event and one 2 h reply timer per website enquiry (LAOS WP-W1-03).
 *
 * The inbox event is a `DomainEvent` row whose id is derived from the source
 * submission id, so the primary key keeps it to one row however often the source
 * retries. It is written as PROCESSING (the outbox poller reads PENDING only)
 * and becomes PROCESSED once the reply task exists. A row left PROCESSING is an
 * enquiry still waiting for its timer; the next retry finishes it.
 */
import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '@intelliflow/db';
import { normaliseActor, type EnquiryActor } from './enquiry-actor';

export const REPLY_WINDOW_MS = 2 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const ENQUIRY_EVENT_TYPE = 'enquiry.received';

type IntakePrisma = Pick<PrismaClient, 'domainEvent' | 'task'>;
type StampPrisma = Pick<PrismaClient, 'lead'>;

export interface Enquiry {
  readonly tenantId: string;
  readonly submissionId: string;
  readonly receivedAt: Date;
  /** Who made the request, as the sender classed it. Absent = unknown. */
  readonly actor?: EnquiryActor;
}

/** Start of `lastError` on an enquiry event whose reply task could not be created. Stable: watch jobs may match it. */
export const REPLY_TASK_FAILED = 'reply-task-failed';

/** The slice of an enquiry event that decides whether its lead waits without a clock. */
export interface EnquiryEventState {
  readonly eventType: string;
  readonly status: string;
  readonly occurredAt: Date;
}

/**
 * The ONE definition of a lead waiting without a 2 h timer: an `enquiry.received` event
 * still PROCESSING (never PROCESSED) more than `graceMs` after the enquiry was received.
 * A read-only watch counts `domain_events` rows with the same three conditions:
 * "eventType" = 'enquiry.received' AND "status" = 'PROCESSING' AND "occurredAt" < now - grace.
 */
export function isWaitingWithoutClock(
  event: EnquiryEventState,
  now: Date,
  graceMs: number
): boolean {
  return (
    event.eventType === ENQUIRY_EVENT_TYPE &&
    event.status === 'PROCESSING' &&
    now.getTime() - event.occurredAt.getTime() > graceMs
  );
}

/** How long a fresh enquiry may sit PROCESSING before it counts as waiting: a normal run takes seconds. */
export const WAITING_GRACE_MS = 5 * 60 * 1000;

export const inboxEventId = (tenantId: string, submissionId: string): string =>
  `inbox:${tenantId}:website:${submissionId}`;

/** True when the payload carries a usable source submit time (receivedAtOf would not fall back). */
export function hasSourceTime(
  payload: Record<string, unknown> | undefined,
  now: Date = new Date()
): boolean {
  const raw = payload?.receivedAt;
  if (typeof raw !== 'string') return false;
  const age = now.getTime() - new Date(raw).getTime();
  return !Number.isNaN(age) && age >= -CLOCK_SKEW_MS && age <= MAX_AGE_MS;
}

/** The source's own submit time; now when missing, unreadable, in the future or over 30 days old. */
export function receivedAtOf(
  payload: Record<string, unknown> | undefined,
  now: Date = new Date()
): Date {
  const raw = payload?.receivedAt;
  if (typeof raw !== 'string') return now;
  const parsed = new Date(raw);
  const age = now.getTime() - parsed.getTime();
  if (Number.isNaN(age) || age < -CLOCK_SKEW_MS || age > MAX_AGE_MS) return now;
  return parsed;
}

/** Name and code only: a database error message can repeat the values of the row. */
const reason = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : 'Error';
  return typeof code === 'string' ? `${name} ${code}` : name;
};

/**
 * Store the enquiry before it is processed. A failure is logged, never thrown:
 * the lead must still be saved. A retry skips the stored row instead of raising a duplicate:
 * pg closes the connection of a refused query, and the call's RLS tenant goes with it.
 */
export async function recordEnquiry(prisma: IntakePrisma, enquiry: Enquiry): Promise<void> {
  const { tenantId, submissionId, receivedAt, actor } = enquiry;
  try {
    await prisma.domainEvent.createMany({
      skipDuplicates: true,
      data: {
        id: inboxEventId(tenantId, submissionId),
        eventType: ENQUIRY_EVENT_TYPE,
        aggregateType: 'Enquiry',
        aggregateId: submissionId,
        occurredAt: receivedAt,
        status: 'PROCESSING',
        // Ids and classes only: the answers stay on the lead.
        payload: {
          source: 'website',
          submissionId,
          receivedAt: receivedAt.toISOString(),
          // When this row was written (occurredAt is the SOURCE time and may be days older):
          // the lead of this enquiry is created just after it.
          recordedAt: new Date().toISOString(),
          actorClass: actor?.actorClass ?? 'unknown',
          actorReason: actor?.actorReason ?? null,
        },
        tenantId,
      },
    });
  } catch (err) {
    // Without the event nothing is marked as waiting, so no reply task either.
    console.error('[inbound.enquiry] inbox event not stored, LEAD WAITING WITHOUT A CLOCK:', {
      submissionId,
      error: reason(err),
    });
  }
}

/** A valid UUID that is the same for the same seed. */
function stableUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The reply task's id: the same for every retry of one enquiry. */
export const replyTaskId = (tenantId: string, submissionId: string): string =>
  stableUuid(inboxEventId(tenantId, submissionId));

/** The id of a late booking's rebook task: the same for every retry of one booking. */
export const rebookTaskId = (tenantId: string, submissionId: string): string =>
  stableUuid(`rebook:${inboxEventId(tenantId, submissionId)}`);

/**
 * The id of the note about an unread phone: the same for every retry of one enquiry on one lead, so
 * there is one note. The lead is part of it: two flows can use the same source id (a portal
 * submission and a booking, say), and a second lead's note must not be skipped as a duplicate.
 */
export const phoneNoteId = (tenantId: string, leadId: string, sourceId: string): string =>
  stableUuid(`phone-note:${leadId}:${inboxEventId(tenantId, sourceId)}`);

/** The ids of a booking's meeting, call task and history entry: the same for every send of it. */
export const bookingIds = (tenantId: string, submissionId: string) => {
  const id = (what: string) =>
    stableUuid(`booking-${what}:${inboxEventId(tenantId, submissionId)}`);
  return { meeting: id('meeting'), callTask: id('task'), history: id('history') };
};

/**
 * Create the reply task due 2 h after the enquiry FIRST arrived, once: the stored event
 * holds that time, a retry may only know its own. The task comes
 * first and the event is closed after it, so a crash in between leaves the event
 * PROCESSING for the next retry. The derived task id keeps it to one task, and a
 * concurrent or repeated run skips it instead of raising a duplicate.
 */
export async function startReplyTimer(
  prisma: IntakePrisma,
  enquiry: Enquiry & { readonly ownerId: string; readonly leadId: string }
): Promise<void> {
  const { tenantId, ownerId, leadId, submissionId, receivedAt } = enquiry;
  const where: Prisma.DomainEventWhereInput = {
    id: inboxEventId(tenantId, submissionId),
    tenantId,
  };
  const waiting: Prisma.DomainEventWhereInput = { ...where, status: 'PROCESSING' };
  try {
    const event = await prisma.domainEvent.findFirst({
      where: waiting,
      select: { occurredAt: true },
    });
    if (!event) return;
    const arrivedAt = event.occurredAt;
    try {
      await prisma.task.createMany({
        skipDuplicates: true,
        data: {
          id: replyTaskId(tenantId, submissionId),
          title: 'Reply to website enquiry',
          description: `Enquiry ${submissionId}, received ${arrivedAt.toISOString()}. Reply within 2 hours.`,
          dueDate: new Date(arrivedAt.getTime() + REPLY_WINDOW_MS),
          priority: 'HIGH',
          status: 'PENDING',
          tenantId,
          ownerId,
          leadId,
        },
      });
    } catch (err) {
      await prisma.domainEvent.updateMany({
        where: waiting,
        data: { lastError: `${REPLY_TASK_FAILED}: ${reason(err)}`.slice(0, 500) },
      });
      throw err;
    }
    await prisma.domainEvent.updateMany({
      where: waiting,
      data: { status: 'PROCESSED', processedAt: new Date(), aggregateId: leadId, lastError: null },
    });
  } catch (err) {
    // The event is still PROCESSING here (or was never stored), the state the watch counts.
    const stuck = isWaitingWithoutClock(
      { eventType: ENQUIRY_EVENT_TYPE, status: 'PROCESSING', occurredAt: receivedAt },
      new Date(),
      0
    );
    console.error('[inbound.enquiry] LEAD WAITING WITHOUT A CLOCK:', {
      leadId,
      submissionId,
      waitingWithoutClock: stuck,
      error: reason(err),
    });
  }
}

/**
 * Put the received time and the actor class on the lead row, once. Each value is written
 * only while its column is still NULL, so a retry or a replay never moves it. Best effort:
 * the lead is already safe, so a failure is logged, never thrown, and the next retry fills it.
 */
export interface StampOptions {
  /** The lead was found, not created by this call. */
  readonly existingLead?: boolean;
  /** The payload carried a usable source time (not a fallback to now). */
  readonly sourceTimeKnown?: boolean;
  /** The lead was found by this submission's own tag: it belongs to this enquiry. */
  readonly sameSubmission?: boolean;
}

export async function stampLead(
  prisma: StampPrisma & Partial<Pick<PrismaClient, 'domainEvent'>>,
  leadId: string,
  tenantId: string,
  enquiry: Pick<Enquiry, 'receivedAt' | 'actor'> & { readonly submissionId?: string },
  options: StampOptions = {}
): Promise<void> {
  try {
    // The FIRST delivery's event holds the enquiry's own time and class: a retry that
    // arrives later must not stamp its own arrival.
    let receivedAt = enquiry.receivedAt;
    let actor = enquiry.actor;
    let first: { occurredAt: Date; payload: unknown } | null = null;
    if (enquiry.submissionId !== undefined && prisma.domainEvent !== undefined) {
      first =
        (await prisma.domainEvent.findFirst({
          where: { id: inboxEventId(tenantId, enquiry.submissionId), tenantId },
          select: { occurredAt: true, payload: true },
        })) ?? null;
      if (first) {
        receivedAt = first.occurredAt;
        const p = (first.payload ?? {}) as { actorClass?: unknown; actorReason?: unknown };
        actor = normaliseActor(p.actorClass, p.actorReason);
      }
    }
    // A lead that already existed is stamped only when it is PROVEN to belong to this
    // submission (found by the submission's own tag: `sameSubmission`). Creation-time
    // proximity proves nothing, so a duplicate-email enquiry never stamps an older lead.
    // The first event of this submission holds its time and class; without one, this call's
    // own time counts only when it is a real source time (not a fallback to now).
    if (options.existingLead === true) {
      if (options.sameSubmission !== true) return;
      if (!first && options.sourceTimeKnown !== true) return;
    }
    // ONE conditional write: both columns come from the same enquiry or neither is written,
    // so two concurrent submissions can never mix one's time with the other's class.
    await prisma.lead.updateMany({
      where: {
        id: leadId,
        tenantId,
        receivedAt: null,
        actorClass: null,
      },
      data: {
        receivedAt,
        actorClass: actor?.actorClass ?? 'unknown',
        actorReason: actor?.actorReason ?? null,
      },
    });
  } catch (err) {
    console.error('[inbound.enquiry] received time or actor class not stored on the lead:', {
      leadId,
      error: reason(err),
    });
  }
}
