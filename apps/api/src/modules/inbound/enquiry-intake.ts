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

const isDuplicate = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'P2002';

/** Name and code only: a database error message can repeat the values of the row. */
const reason = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : 'Error';
  return typeof code === 'string' ? `${name} ${code}` : name;
};

/**
 * Store the enquiry before it is processed. A failure is logged, never thrown:
 * the lead must still be saved.
 */
export async function recordEnquiry(prisma: IntakePrisma, enquiry: Enquiry): Promise<void> {
  const { tenantId, submissionId, receivedAt, actor } = enquiry;
  try {
    await prisma.domainEvent.create({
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
    if (isDuplicate(err)) return;
    // Without the event nothing is marked as waiting, so no reply task either.
    console.error('[inbound.enquiry] inbox event not stored, LEAD WAITING WITHOUT A CLOCK:', {
      submissionId,
      error: reason(err),
    });
  }
}

/** A valid UUID that is the same for every retry of one enquiry. */
export function replyTaskId(tenantId: string, submissionId: string): string {
  const hex = createHash('sha256').update(inboxEventId(tenantId, submissionId)).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Create the reply task due 2 h after the enquiry arrived, once. The task comes
 * first and the event is closed after it, so a crash in between leaves the event
 * PROCESSING for the next retry. The derived task id makes the primary key refuse
 * a second task from a concurrent or repeated run.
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
    if ((await prisma.domainEvent.count({ where: waiting })) === 0) return;
    try {
      await prisma.task.create({
        data: {
          id: replyTaskId(tenantId, submissionId),
          title: 'Reply to website enquiry',
          description: `Enquiry ${submissionId}, received ${receivedAt.toISOString()}. Reply within 2 hours.`,
          dueDate: new Date(receivedAt.getTime() + REPLY_WINDOW_MS),
          priority: 'HIGH',
          status: 'PENDING',
          tenantId,
          ownerId,
          leadId,
        },
        select: { id: true },
      });
    } catch (err) {
      if (!isDuplicate(err)) {
        await prisma.domainEvent.updateMany({
          where: waiting,
          data: { lastError: `${REPLY_TASK_FAILED}: ${reason(err)}`.slice(0, 500) },
        });
        throw err;
      }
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
/** The original event is written just before its lead: the lead dates from this window after it. */
const ORIGINAL_EVENT_SKEW_MS = 60 * 1000;
const ORIGINAL_EVENT_WINDOW_MS = 10 * 60 * 1000;

export interface StampOptions {
  /** The lead was found, not created by this call: stamp it only from a real source time. */
  readonly existingLead?: boolean;
  /** The payload carried a usable source time (not a fallback to now). */
  readonly sourceTimeKnown?: boolean;
  /** This call carries the same submission that created the lead (a replay, not a duplicate). */
  readonly sameSubmission?: boolean;
  /** Skip a lead younger than this: its creating call stamps it with its own time. */
  readonly minLeadAgeMs?: number;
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
    // A replay of a lead stored before the columns must not invent a time. Without a source
    // time on this call, only the ORIGINAL delivery's event can vouch for one: it was written
    // just before the lead (the lead was created after it). An event written by a later replay
    // of an older lead is dated after the lead and is refused by the window below.
    const createdAt: { lt?: Date; gte?: Date; lte?: Date } = {};
    // The same submission again with its own source time vouches for itself. Any other
    // existing-lead call (a duplicate email from another enquiry, or no source time) must
    // be vouched for by the event's write time: never stamp another enquiry's time or class.
    const selfVouched = options.sameSubmission === true && options.sourceTimeKnown === true;
    if (options.existingLead === true && !selfVouched) {
      if (!first) return;
      const recorded = Date.parse(
        String((first.payload as { recordedAt?: unknown } | null)?.recordedAt ?? '')
      );
      // An event with no write time cannot vouch for the lead's age: leave the lead alone.
      if (Number.isNaN(recorded)) return;
      createdAt.gte = new Date(recorded - ORIGINAL_EVENT_SKEW_MS);
      createdAt.lte = new Date(recorded + ORIGINAL_EVENT_WINDOW_MS);
    }
    if (options.minLeadAgeMs !== undefined) {
      createdAt.lt = new Date(Date.now() - options.minLeadAgeMs);
    }
    // ONE conditional write: both columns come from the same enquiry or neither is written,
    // so two concurrent submissions can never mix one's time with the other's class.
    await prisma.lead.updateMany({
      where: {
        id: leadId,
        tenantId,
        receivedAt: null,
        actorClass: null,
        ...(Object.keys(createdAt).length > 0 ? { createdAt } : {}),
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
