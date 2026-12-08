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

export const REPLY_WINDOW_MS = 2 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const ENQUIRY_EVENT_TYPE = 'enquiry.received';

type IntakePrisma = Pick<PrismaClient, 'domainEvent' | 'task'>;

export interface Enquiry {
  readonly tenantId: string;
  readonly submissionId: string;
  readonly receivedAt: Date;
}

export const inboxEventId = (tenantId: string, submissionId: string): string =>
  `inbox:${tenantId}:website:${submissionId}`;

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

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Store the enquiry before it is processed. A failure is logged, never thrown:
 * the lead must still be saved.
 */
export async function recordEnquiry(prisma: IntakePrisma, enquiry: Enquiry): Promise<void> {
  const { tenantId, submissionId, receivedAt } = enquiry;
  try {
    await prisma.domainEvent.create({
      data: {
        id: inboxEventId(tenantId, submissionId),
        eventType: ENQUIRY_EVENT_TYPE,
        aggregateType: 'Enquiry',
        aggregateId: submissionId,
        occurredAt: receivedAt,
        status: 'PROCESSING',
        // Ids only: the answers stay on the lead.
        payload: { source: 'website', submissionId, receivedAt: receivedAt.toISOString() },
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
          data: { lastError: reason(err).slice(0, 500) },
        });
        throw err;
      }
    }
    await prisma.domainEvent.updateMany({
      where: waiting,
      data: { status: 'PROCESSED', processedAt: new Date(), aggregateId: leadId },
    });
  } catch (err) {
    console.error('[inbound.enquiry] LEAD WAITING WITHOUT A CLOCK:', {
      leadId,
      submissionId,
      error: reason(err),
    });
  }
}
