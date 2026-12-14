/**
 * MVP-013, Aurora to Google: the user's appointments are written to their primary Google calendar.
 *
 * - Appointments that have no link yet become events, created with an id made from the appointment
 *   (eventIdFor), so a create whose answer was lost and is tried again finds its own event.
 * - Linked appointments changed since they were last synced are patched (only what the CRM owns of
 *   the event: guests, a Meet link and reminders on Google's side stay).
 * - A cancelled appointment, or a deleted one, takes the event it made with it. An event that came
 *   from Google is never deleted from here: cancelling its appointment in Aurora leaves the user's
 *   own event alone. An event Google no longer has is not a reason to cancel the appointment here:
 *   the pull cancels it when Google reports the deletion.
 * - No guests are written, so Google never emails anyone on the user's behalf.
 * - Every query carries the connection's tenant and the user: only the user's own appointments go out.
 *
 * One item failing on its own (Google refused one event) is counted and the round goes on; a
 * withdrawn permission or a rate limit stops the round and is thrown for the caller to handle.
 */
import { createHash } from 'node:crypto';
import type { CalendarAppointmentLike } from '@intelliflow/adapters';
import {
  CalendarAuthenticationError,
  CalendarConflictError,
  CalendarEventNotFoundError,
  CalendarRateLimitError,
} from '@intelliflow/application';
import { Prisma } from '@intelliflow/db';
import { errorCause } from '../email/mail-sync-report';
import {
  ACTIVE_STATUSES,
  activeAccountLinks,
  appointmentFields,
  fenced,
  isPersonal,
  prismaCode,
  ownsConnection,
  stillOwned,
  throwIfAbandoned,
  SyncOwnershipLost,
  type SyncContext,
} from './google-calendar-links';

/** An appointment that ended longer ago than this is left alone: the sync is for what is coming up. */
export const PAST_GRACE_MS = 24 * 60 * 60_000;

/** Writes to Google per round; the rest is picked up next round. */
const MAX_WRITES = 50;
/** Links read per query while looking for appointments changed in Aurora (paged by link id). */
const LINKS_PAGE = 100;
/**
 * A refused item waits 5 minutes after its first failure, then twice as long each time, up to a day:
 * it is never given up on, so an edit that fixes it (or Google changing its mind) gets through within a day.
 */
const RETRY_BASE_MS = 5 * 60_000;
const RETRY_MAX_MS = 24 * 60 * 60_000;
/** A change in Google counts as the user's, against one here, only if made this long after it. */
const IN_FLIGHT_MS = 60_000;

/**
 * The id an Aurora appointment's event is created with in a connection's calendar. Google keeps ids
 * unique per calendar and accepts the characters 0-9 and a-v (base32hex), 5 to 1024 of them: a sha-256
 * in hex fits. The same appointment always gets the same id, so a create whose answer was lost and is
 * tried again finds its own event (409) instead of making a second one.
 */
export function eventIdFor(calendarConnectionId: string, appointmentId: string): string {
  return createHash('sha256').update(`${calendarConnectionId}:${appointmentId}`).digest('hex');
}

/**
 * An appointment row as the adapter writes it to Google. No guests: an invitation would email people
 * on the user's behalf, which a sync must never do.
 */
export function toCalendarAppointment(row: {
  id: string;
  title: string;
  description: string | null;
  location: string | null;
  startTime: Date;
  endTime: Date;
  status: string;
}): CalendarAppointmentLike {
  return {
    id: { value: row.id },
    title: row.title,
    description: row.description,
    location: row.location,
    startTime: row.startTime,
    endTime: row.endTime,
    attendeeIds: [],
    isCancelled: row.status === 'CANCELLED',
  };
}

export interface PushResult {
  /** False when more was left than one round writes. */
  complete: boolean;
}

/** An error that ends the round rather than one item. */
function endsRound(error: unknown): boolean {
  return (
    error instanceof CalendarAuthenticationError ||
    error instanceof CalendarRateLimitError ||
    error instanceof SyncOwnershipLost
  );
}

/**
 * Runs one item: an error of its own is counted, logged (its id and error code, never its content)
 * and swallowed, anything else ends the round. The item is still a candidate next round: the queries
 * select by what is not yet written.
 */
async function item(ctx: SyncContext, id: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (endsRound(error)) throw error;
    ctx.report.itemFailures += 1;
    console.warn('[calendar-sync] push item failed', { id, ...errorCause(error) });
  }
}

function must<T>(result: { isFailure: boolean; error?: unknown; value?: T }): T {
  throwIfAbandoned(result);
  if (result.isFailure) throw result.error;
  return result.value as T;
}

/**
 * Writes Aurora's changes to Google. The patch step runs only when the pull finished: a patch could
 * otherwise reach an event the user deleted in Google that the pull has not heard of yet.
 */
export async function pushChanges(
  ctx: SyncContext,
  options: { patch: boolean } = { patch: true }
): Promise<PushResult> {
  const cutoff = new Date(ctx.now.getTime() - PAST_GRACE_MS);
  let budget = MAX_WRITES;
  let complete = options.patch;
  const steps = options.patch
    ? [removeEvents, createEvents, patchEvents]
    : [removeEvents, createEvents];
  for (const step of steps) {
    if (budget <= 0 || !ctx.hasTime()) {
      complete = false;
      break;
    }
    const used = await step(ctx, cutoff, budget);
    budget -= used.writes;
    complete = complete && used.complete;
  }
  return { complete };
}
interface StepResult {
  writes: number;
  complete: boolean;
}

/** May this link be written to now? Not while it waits after a failure, unless its appointment was edited since. */
function eligible(ctx: SyncContext, link: any): boolean {
  if (!link.nextPushAt || link.nextPushAt.getTime() <= ctx.now.getTime()) return true;
  const edited = link.appointment?.updatedAt?.getTime() ?? 0;
  return edited > (link.updatedAt?.getTime() ?? 0);
}

/**
 * Pages the connection's links that match `where` by id and runs `work` on each one `wants` and that is
 * eligible, as it is found: a scan cannot use up the round's time before anything is written, and a
 * backlog is not hidden behind rows already in step. A failing item is remembered on its link (it waits,
 * later each time) and the round goes on.
 */
async function scanLinks(
  ctx: SyncContext,
  where: object,
  budget: number,
  wants: (link: any) => boolean,
  work: (link: any) => Promise<void>
): Promise<StepResult> {
  const { tenantId, id: calendarConnectionId } = ctx.connection;
  let writes = 0;
  let after = '';
  for (;;) {
    const page: any[] = await ctx.prisma.calendarEventLink.findMany({
      where: {
        tenantId,
        calendarConnectionId,
        ...activeAccountLinks(ctx),
        id: { gt: after },
        ...where,
      },
      include: { appointment: true },
      orderBy: { id: 'asc' },
      take: LINKS_PAGE,
    });
    if (page.length === 0) return { writes, complete: true };
    after = page[page.length - 1].id;
    for (const link of page.filter((l) => wants(l) && eligible(ctx, l))) {
      if (writes >= budget || !ctx.hasTime()) return { writes, complete: false };
      writes += 1;
      await item(ctx, link.id, async () => {
        try {
          await work(link);
        } catch (error) {
          await failedAttempt(ctx, link, error);
          throw error;
        }
      });
    }
    if (!ctx.hasTime()) return { writes, complete: false };
  }
}

/** Would this appointment be sent to Google as a new event? */
function qualifiesForCreate(appointment: any, ctx: SyncContext, cutoff: Date): boolean {
  return (
    !!appointment &&
    appointment.organizerId === ctx.connection.userId &&
    (ACTIVE_STATUSES as readonly string[]).includes(appointment.status) &&
    appointment.endTime.getTime() >= cutoff.getTime() &&
    (appointment.recurrence ?? null) === null
  );
}

/**
 * Events to take down: the event of an appointment that was cancelled or deleted, or is no longer the
 * connection user's (reassigned), when Aurora made that event.
 */
async function removeEvents(ctx: SyncContext, cutoff: Date, budget: number): Promise<StepResult> {
  const { tenantId, userId } = ctx.connection;
  const where = {
    origin: 'AURORA',
    remoteCancelledAt: null,
    OR: [
      { appointmentId: null },
      { appointment: { status: 'CANCELLED' } },
      { appointment: { organizerId: { not: userId } } },
      // A create that never finished whose appointment no longer qualifies for one (it ended, or became
      // recurring) would stay pending for good, and the pull leaves pending links alone.
      { pending: true },
    ],
  };
  return scanLinks(
    ctx,
    where,
    budget,
    (link) => !link.pending || !qualifiesForCreate(link.appointment, ctx, cutoff),
    async (link) => {
      await stillOwned(ctx);
      must(await ctx.gateway.deleteEvent(ctx.tokens, link.googleEventId, ownsConnection(ctx)));
      // Its appointment is gone: nothing left to track. Otherwise keep the link, marked, so the
      // event is never made again (and a create that never finished is not finished later).
      const reassigned =
        link.appointment?.organizerId !== undefined &&
        link.appointment.organizerId !== userId &&
        link.appointment.status !== 'CANCELLED';
      if (link.appointmentId === null) {
        await fenced(ctx, (tx) =>
          tx.calendarEventLink.delete({ where: { id: link.id, tenantId } })
        );
      } else {
        // A reassigned appointment lets go of its link (the tombstone stays for the old event), so if it
        // comes back to this user it is made again as a new event.
        await fenced(ctx, (tx) =>
          tx.calendarEventLink.update({
            where: { id: link.id, tenantId },
            data: {
              remoteCancelledAt: ctx.now,
              pending: false,
              ...(reassigned ? { appointmentId: null } : {}),
            },
          })
        );
      }
      ctx.report.pushedDeleted += 1;
    }
  );
}
/** A link's write failed: it waits, later and less often each time, and the rest goes on. */
async function failedAttempt(ctx: SyncContext, link: any, error: unknown): Promise<void> {
  if (endsRound(error)) return; // a rate limit or a lost permission is not this item's fault
  const attempts = link.pushAttempts ?? 0;
  const wait = Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_MAX_MS);
  await fenced(ctx, (tx) =>
    tx.calendarEventLink.update({
      where: { id: link.id, tenantId: ctx.connection.tenantId },
      data: { pushAttempts: attempts + 1, nextPushAt: new Date(ctx.now.getTime() + wait) },
    })
  );
}

/** Does the event Google has hold what the appointment says? */
function sameContent(event: any, row: any): boolean {
  return (
    event.title === row.title &&
    (event.location ?? null) === (row.location ?? null) &&
    (event.description ?? null) === (row.description ?? null) &&
    event.startTime.getTime() === row.startTime.getTime() &&
    event.endTime.getTime() === row.endTime.getTime()
  );
}

/**
 * Events to make: the user's live appointments that have no link in this calendar yet, and creates
 * that did not finish. The link is written first, pending, with the id the event will have: it says
 * the event is Aurora's (the pull leaves it alone) and a lost answer cannot leave the appointment
 * unlinked.
 */
async function createEvents(ctx: SyncContext, cutoff: Date, budget: number): Promise<StepResult> {
  const { tenantId, id: calendarConnectionId, userId } = ctx.connection;
  const live = {
    tenantId,
    organizerId: userId,
    status: { in: [...ACTIVE_STATUSES] },
    endTime: { gte: cutoff },
    // A recurring appointment is one row with its first occurrence and a rule that cannot be written to
    // Google yet: it is not pushed (as one event it would be wrong, and a series half-way would be missing).
    recurrence: { equals: Prisma.DbNull },
  };
  // Creates that did not finish first, by the same rule as every other write: not while waiting after a
  // failure, unless the appointment was edited since (which may be what fixes it).
  const { id: mbx } = ctx.connection;
  const pendingWhere = { pending: true, remoteCancelledAt: null, appointment: live };
  const finishing = await scanLinks(
    ctx,
    pendingWhere,
    budget,
    () => true,
    (link) => makeEvent(ctx, link, link.appointment)
  );
  if (!finishing.complete || finishing.writes >= budget) {
    return { writes: finishing.writes, complete: false };
  }
  const room = budget - finishing.writes;
  const fresh: any[] = await ctx.prisma.appointment.findMany({
    // No link under ANY account of this connection: an appointment linked under another Google account is not
    // exported here (see forgetOtherAccount in the pull), so an account switch never duplicates it.
    where: { ...live, calendarLinks: { none: { calendarConnectionId: mbx } } },
    orderBy: { startTime: 'asc' },
    take: room,
  });
  let writes = finishing.writes;
  for (const row of fresh) {
    if (!ctx.hasTime()) return { writes, complete: false };
    writes += 1;
    await item(ctx, row.id, async () => {
      const link = await startLink(ctx, row);
      if (!link) return;
      try {
        await makeEvent(ctx, link, row);
      } catch (error) {
        await failedAttempt(ctx, link, error);
        throw error;
      }
    });
  }
  return { writes, complete: fresh.length < room };
}
/**
 * The pending link of an appointment; null when it has a link already (made meanwhile). The event id is
 * made from the connection and the appointment; if an old tombstone holds that id (the appointment was
 * reassigned away and has come back), a new one is made, so it gets a new event.
 */
async function startLink(ctx: SyncContext, row: any): Promise<any | null> {
  const { tenantId, id: calendarConnectionId } = ctx.connection;
  const make = (googleEventId: string) =>
    fenced(ctx, (tx) =>
      tx.calendarEventLink.create({
        data: {
          tenantId,
          calendarConnectionId,
          googleAccount: ctx.connection.account,
          appointmentId: row.id,
          googleEventId,
          origin: 'AURORA',
          pending: true,
        },
      })
    );
  try {
    return await make(eventIdFor(calendarConnectionId, row.id));
  } catch (error) {
    if (prismaCode(error) !== 'P2002') throw error;
  }
  const linked = await ctx.prisma.calendarEventLink.findFirst({
    where: { tenantId, calendarConnectionId, appointmentId: row.id },
  });
  if (linked) return null;
  return make(eventIdFor(calendarConnectionId, `${row.id}:${ctx.now.getTime()}`));
}
/** Creates the event of a pending link, then settles the link. */
async function makeEvent(ctx: SyncContext, link: any, row: any): Promise<void> {
  // A failure is recorded on the link by the caller, once.
  // The revision this create sends, remembered on the pending link (the first attempt's stays): if the
  // answer is lost, it tells an edit made here since from one made in Google.
  const sent: Date = link.localSyncedAt ?? row.updatedAt;
  if (!link.localSyncedAt) {
    await fenced(ctx, (tx) =>
      tx.calendarEventLink.update({
        where: { id: link.id, tenantId: ctx.connection.tenantId },
        data: { localSyncedAt: sent },
      })
    );
  }
  // Immediately before the call: a connection that changed hands during the update above is not written to.
  await stillOwned(ctx);
  const event = must(
    await ctx.gateway.createEvent(ctx.tokens, toCalendarAppointment(row), `${row.id}:create`, {
      eventId: link.googleEventId,
      guard: ownsConnection(ctx),
    })
  );
  // An event Google answers 409 for that is cancelled there (deleted by the user after an earlier
  // create whose answer was lost) is not brought back: the link is marked, like a deletion. One that
  // is there with older content (the appointment was edited between the tries) is patched next.
  const gone = event.status === 'cancelled';
  const hidden = !gone && isPersonal(event);
  const { tenantId } = ctx.connection;
  const settled = {
    pending: false,
    etag: event.etag ?? null,
    remoteUpdatedAt: event.lastModified,
    // A private or confidential event is marked like the pull marks one made private: nothing is written
    // to it again.
    ...(gone || hidden ? { remoteCancelledAt: ctx.now } : {}),
    localSyncedAt: sameContent(event, row) || hidden ? row.updatedAt : null,
    pushAttempts: 0,
    nextPushAt: null,
  };
  // The event was deleted in Google: the appointment is cancelled, as when the pull hears of a
  // deletion, and the link settled with it.
  await fenced(ctx, async (tx: any) => {
    if (gone) {
      await tx.appointment.updateMany({
        where: { id: row.id, tenantId, status: { in: [...ACTIVE_STATUSES] } },
        data: {
          status: 'CANCELLED',
          cancelledAt: ctx.now,
          cancellationReason: 'Cancelled in Google Calendar',
        },
      });
    }
    // An event found with other content was edited in Google, or Aurora's appointment was edited here since
    // the revision sent. Aurora not changed since: Google's content is adopted. Changed on both sides: the
    // newer wins, Google's counting only if made over a minute later (a commit that was still in flight
    // when the appointment was edited is not an edit by the user). Never a private event's content.
    const editedHere = row.updatedAt.getTime() > sent.getTime();
    const googleNewer = event.lastModified.getTime() > row.updatedAt.getTime() + IN_FLIGHT_MS;
    if (!gone && (!editedHere || googleNewer) && !sameContent(event, row) && !isPersonal(event)) {
      const adopted = await tx.appointment.updateMany({
        where: { id: row.id, tenantId, updatedAt: row.updatedAt },
        data: appointmentFields(event),
      });
      if (adopted.count > 0) {
        const fresh = await tx.appointment.findFirst({ where: { id: row.id, tenantId } });
        settled.localSyncedAt = fresh.updatedAt;
      }
    }
    await tx.calendarEventLink.update({ where: { id: link.id, tenantId }, data: settled });
  });
  if (gone) ctx.report.cancelled += 1;
  else if (hidden) ctx.report.skipped += 1;
  else ctx.report.pushedCreated += 1;
}

/** A link whose appointment was edited in Aurora since the last sync. */
function isEdited(link: any): boolean {
  return (
    link.localSyncedAt === null ||
    link.appointment.updatedAt.getTime() > link.localSyncedAt.getTime()
  );
}

/**
 * The ids of the links whose appointment was edited in Aurora since it was last synced and that may be
 * written to now. The database does the comparing, so a round with nothing edited reads ids only: it
 * never loads every linked appointment (an imported calendar is hundreds of them, every few minutes,
 * which on its own would spend the egress budget). Same rules as `isEdited` and `eligible`.
 */
async function editedLinkIds(ctx: SyncContext, cutoff: Date): Promise<string[]> {
  const { tenantId, id: calendarConnectionId, userId } = ctx.connection;
  const rows: Array<{ id: string }> = await ctx.prisma.$queryRaw`
    SELECT l.id
    FROM calendar_event_links l
    JOIN appointments a ON a.id = l."appointmentId"
    WHERE l."tenantId" = ${tenantId}
      AND l."calendarConnectionId" = ${calendarConnectionId}
      AND l."googleAccount" = ${ctx.connection.account}
      AND l."remoteCancelledAt" IS NULL
      AND l.pending = false
      AND a."tenantId" = ${tenantId}
      AND a."organizerId" = ${userId}
      AND a.status::text = ANY(${[...ACTIVE_STATUSES]}::text[])
      AND a."endTime" >= ${cutoff}
      AND a.recurrence IS NULL
      AND (l."localSyncedAt" IS NULL OR a."updatedAt" > l."localSyncedAt")
      AND (l."nextPushAt" IS NULL OR l."nextPushAt" <= ${ctx.now} OR a."updatedAt" > l."updatedAt")
    ORDER BY l.id`;
  return rows.map((r) => r.id);
}

/** Events to change: linked live appointments of the user edited in Aurora since they were last synced. */
async function patchEvents(ctx: SyncContext, cutoff: Date, budget: number): Promise<StepResult> {
  const { tenantId, userId } = ctx.connection;
  const ids = await editedLinkIds(ctx, cutoff);
  if (ids.length === 0) return { writes: 0, complete: true };
  const where = {
    AND: [{ id: { in: ids } }],
    remoteCancelledAt: null,
    pending: false,
    appointment: {
      tenantId,
      organizerId: userId,
      status: { in: [...ACTIVE_STATUSES] },
      endTime: { gte: cutoff },
      recurrence: { equals: Prisma.DbNull },
    },
  };
  // The rows are read again here with the full rules (and fresh): the query above only narrows what is
  // loaded, it never decides alone what is written.
  return scanLinks(ctx, where, budget, isEdited, (link) => patchOne(ctx, link));
}
async function patchOne(
  ctx: SyncContext,
  link: any,
  etag = link.etag ?? undefined,
  retry = true
): Promise<void> {
  const appointment = link.appointment;
  // The etag the link holds goes as If-Match: Google refuses (412) when the event changed since, and an
  // edit made there between the pull and now is never overwritten.
  await stillOwned(ctx);
  const result = await ctx.gateway.patchEvent(
    ctx.tokens,
    link.googleEventId,
    toCalendarAppointment(appointment),
    etag,
    ownsConnection(ctx)
  );
  throwIfAbandoned(result);
  if (result.isFailure) {
    // Google no longer has the event. A deletion there reaches us as a cancelled event in the next
    // read, which cancels the appointment: doing it here too could cancel appointments of a calendar
    // that is not the one these links were made for (another Google account). Marked as seen, so it
    // is tried again only when the appointment changes.
    if (result.error instanceof CalendarEventNotFoundError) {
      await fenced(ctx, (tx) =>
        tx.calendarEventLink.update({
          where: { id: link.id, tenantId: ctx.connection.tenantId },
          data: { localSyncedAt: appointment.updatedAt },
        })
      );
      ctx.report.skipped += 1;
      return;
    }
    if (result.error instanceof CalendarConflictError && retry) return resolveConflict(ctx, link);
    throw result.error;
  }
  const event = result.value;
  // The answer is written only if the connection is still the one the call was made for.
  await fenced(ctx, (tx) =>
    tx.calendarEventLink.update({
      where: { id: link.id, tenantId: ctx.connection.tenantId },
      data: {
        etag: event.etag ?? null,
        remoteUpdatedAt: event.lastModified,
        localSyncedAt: appointment.updatedAt,
        pushAttempts: 0,
        nextPushAt: null,
      },
    })
  );
  ctx.report.pushedUpdated += 1;
}

/**
 * Google changed the event since the etag the link holds (an edit the pull has not delivered yet). The
 * newer wins, as in the pull: Google's edit is adopted, or Aurora's is sent again over the fresh etag.
 */
async function resolveConflict(ctx: SyncContext, link: any): Promise<void> {
  const appointment = link.appointment;
  await stillOwned(ctx);
  const current = must(await ctx.gateway.getEvent(ctx.tokens, link.googleEventId));
  // Gone, cancelled or private there: the pull deals with it when Google reports it. Not this round.
  if (!current || current.status === 'cancelled' || isPersonal(current)) {
    ctx.report.skipped += 1;
    return;
  }
  if (current.lastModified.getTime() <= appointment.updatedAt.getTime()) {
    return patchOne(ctx, link, current.etag ?? undefined, false);
  }
  const { tenantId } = ctx.connection;
  await fenced(ctx, async (tx: any) => {
    const adopted = await tx.appointment.updateMany({
      where: { id: appointment.id, tenantId, updatedAt: appointment.updatedAt },
      data: appointmentFields(current),
    });
    if (adopted.count === 0) return; // edited here meanwhile: decided again next round
    const fresh = await tx.appointment.findFirst({ where: { id: appointment.id, tenantId } });
    await tx.calendarEventLink.update({
      where: { id: link.id, tenantId },
      data: {
        etag: current.etag ?? null,
        remoteUpdatedAt: current.lastModified,
        localSyncedAt: fresh.updatedAt,
        pushAttempts: 0,
        nextPushAt: null,
      },
    });
    ctx.report.updated += 1;
  });
}
