/**
 * Pausing the plan of a workspace (#1697).
 *
 * A pause starts at the end of the paid period, skips one, two or three monthly bills, and the bill
 * after it is taken on its normal day. One request to Stripe writes all of it; no job of ours starts
 * or ends a pause.
 *
 * It takes the same lock as a plan change. The row of that work stays as the mark that the workspace
 * had its pause, which it may once in twelve months. A pause taken off before it began leaves a row of
 * its own, and does not count. Without a clear answer the row stays open, and the next look or plan
 * action reads at Stripe how it ended: nothing is sent a second time then.
 */

import { TRPCError } from '@trpc/server';
import { PLAN_CHANGED_MEANWHILE_MESSAGE } from '@intelliflow/validators';
import { dayOf } from './before-renewal';
import { REFUSALS, alarm, failureOf, refuse, type Answer, type Db } from './one-subscription';
import {
  NO_PAUSE_MARKS,
  addMonths,
  dateOf,
  marksOf,
  pauseDates,
  pauseOf,
  secondsOf,
  type PauseDates,
} from './pause-dates';
import { cannot, isTimeBefore, whyNotPaused } from './pause-refusals';
import { NotConfirmedError, underLock, type Free } from './plan-change';
import {
  readPlan,
  type PlanChangeStripe,
  type PlanInStripe,
  type PlanOrder,
} from './plan-change-stand';
import { PAUSE_MARK, planChangeIn } from './plan-change-request';

/**
 * Whether anyone may start a pause. Off unless it is switched on: what the workspace may do while it
 * is paused has to be settled first. A pause that was made before can still be taken off or ended.
 */
export const isPauseOn = (): boolean => process.env.BILLING_PAUSE_ENABLED === 'true';

/** One pause in so many months, counted from the day it starts. */
const ONE_PAUSE_IN_MONTHS = 12;

const NOT_WORKED_OUT_MESSAGE =
  'We could not work out the dates of your pause, so nothing was changed. Write to us and we will help.';
const PAUSE_BEGUN_MESSAGE =
  'Your pause is about to start. You can resume your plan once it has started.';

/** When the last pause of the workspace began, unless that one was taken off before. */
async function lastPause(db: Db, tenantId: string): Promise<Date | undefined> {
  const rows = await db.billingCheckoutAttempt.findMany({
    where: { tenantId, state: 'SETTLED', request: { startsWith: PAUSE_MARK } },
  });
  const works = rows.map(({ id, request }) => ({ id, pause: planChangeIn(request)?.pause }));
  const removed = new Set(works.map(({ pause }) => (pause?.kind === 'remove' ? pause.of : '')));
  const starts = works.flatMap(({ id, pause }) =>
    pause?.kind === 'set' && !removed.has(id) ? pause.from : []
  );
  return starts.length > 0 ? dateOf(Math.max(...starts)) : undefined;
}

/** Why the plan cannot be paused now, or null. */
export async function whyNoPause(
  db: Db,
  tenantId: string,
  plan: PlanInStripe,
  now = new Date()
): Promise<string | null> {
  const why = whyNotPaused(plan, now);
  if (why) return why;
  const last = await lastPause(db, tenantId);
  const next = last && addMonths(last, ONE_PAUSE_IN_MONTHS);
  if (!next || now >= next) return null;
  return `Your workspace has already had a pause in the last 12 months. The next one is possible from ${dayOf(next)}.`;
}

function datesOf(plan: PlanInStripe, months: number): PauseDates {
  const dates = pauseDates(plan, months);
  if (dates) return dates;
  alarm('The dates of a pause do not fit the plan', { subscriptionId: plan.id });
  return cannot(NOT_WORKED_OUT_MESSAGE);
}

/** What the page offers: each length with its days. */
export const pauseChoices = (plan: PlanInStripe, lengths: readonly number[]) =>
  lengths.map((months) => {
    const { from, until } = datesOf(plan, months);
    return { months, from, until };
  });

/** The one request of work on a pause, and how its result looks at Stripe. */
interface PauseRequest {
  send: (idempotencyKey: string) => Promise<Answer<unknown>>;
  isDone: (plan: PlanInStripe) => boolean;
  /** Refuses when it has become too late: called right before each request. */
  check?: () => void;
}

/** Sends it, and believes what Stripe shows afterwards. */
export async function askAboutPause(
  stripe: PlanChangeStripe,
  { plan, attemptId, noteAsked }: Free,
  { send, isDone, check }: PauseRequest
): Promise<PlanInStripe> {
  await noteAsked();
  check?.();
  let answer = await send(attemptId);
  const isRefused = () => answer.isFailure && REFUSALS.has(failureOf(answer).code ?? '');
  if (answer.isFailure && !isRefused()) {
    // No answer is not a refusal. With the same key, asking again does it once.
    try {
      await noteAsked();
      check?.();
      answer = await send(attemptId);
    } catch (error) {
      console.error('[Billing] A request about a pause was not sent again', { attemptId, error });
    }
  }
  const after = await readPlan(stripe, plan.id).catch((error: unknown) => {
    throw isRefused() ? error : new NotConfirmedError(error);
  });
  if (isDone(after)) return after;
  if (!isRefused()) throw new NotConfirmedError();
  throw new TRPCError({ code: 'BAD_REQUEST', message: failureOf(answer).message });
}

/** Sets the pause the customer confirmed: these dates, or none. */
export async function pausePlan(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder,
  { months, until: shown }: { months: number; until: Date }
): Promise<PlanInStripe> {
  const { tenantId } = order;
  const checked = async (plan: PlanInStripe) => {
    const why = await whyNoPause(db, tenantId, plan);
    if (why) cannot(why);
    const dates = datesOf(plan, months);
    if (dates.until.getTime() !== shown.getTime()) refuse(PLAN_CHANGED_MEANWHILE_MESSAGE);
    return dates;
  };
  const { from, until } = await checked(order.plan);
  const isDone = ({ metadata }: PlanInStripe) => metadata?.pauseUntil === String(secondsOf(until));
  const work = async (free: Free) => {
    const { resumesAt } = await checked(free.plan);
    const metadata = marksOf(free.attemptId, { from, until });
    return askAboutPause(stripe, free, {
      send: (idempotencyKey) =>
        stripe.pauseSubscription(free.plan.id, resumesAt, { metadata, idempotencyKey }),
      isDone: (plan) => plan.metadata?.pauseId === free.attemptId && !!plan.pauseCollection,
      check: () => {
        const why = whyNotPaused(free.plan);
        if (why) cannot(why);
      },
    });
  };
  const pause = { kind: 'set', from: secondsOf(from), until: secondsOf(until) } as const;
  return underLock(db, stripe, order, { work, isDone, pause });
}

/** The work that takes a planned pause off the plan. The pause then does not count as used. */
export const removalOf = ({ metadata }: PlanInStripe) =>
  ({ kind: 'remove', of: metadata?.pauseId ?? '' }) as const;

function refuseBegun(plan: PlanInStripe): void {
  const now = new Date();
  const pause = pauseOf(plan, now);
  if (pause?.state !== 'planned') refuse(PLAN_CHANGED_MEANWHILE_MESSAGE);
  if (!isTimeBefore(pause.from!, now)) cannot(PAUSE_BEGUN_MESSAGE);
}

/** Takes a pause off before it begins. Nothing is charged: the next bill comes on its normal day. */
export async function removePause(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder
): Promise<PlanInStripe> {
  refuseBegun(order.plan);
  const isDone = (plan: PlanInStripe) => !plan.metadata?.pauseId && !plan.pauseCollection;
  const work = (free: Free) =>
    askAboutPause(stripe, free, {
      send: (idempotencyKey) =>
        stripe.endPause(free.plan.id, { metadata: NO_PAUSE_MARKS, idempotencyKey }),
      isDone,
      check: () => refuseBegun(free.plan),
    });
  return underLock(db, stripe, order, { work, isDone, pause: removalOf(order.plan) });
}
