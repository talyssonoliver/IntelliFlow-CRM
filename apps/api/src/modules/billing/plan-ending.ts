/**
 * Setting a plan to end, and taking that back (#1697). Nothing is charged, but it takes the same lock
 * as a plan change, so that the two never cross. Stripe is read afterwards: that says whether it is
 * done.
 */

import { CustomerBusyError, underCustomerLock } from './customer-lock';
import { dbTime } from './db-clock';
import {
  IN_FLIGHT_MS,
  isWithin,
  openRow,
  refuse,
  type Answer,
  type Db,
  type OpenAttempt,
} from './one-subscription';
import {
  NotConfirmedError,
  isFreeWork,
  plannedOf,
  readAfter,
  removeFirst,
  underLock,
  type Free,
} from './plan-change';
import { refusal, restorePlanned } from './plan-change-payment';
import {
  isFreeDone,
  readPlan,
  targetOf,
  type PlanChangeStripe,
  type PlanInStripe,
  type PlanOrder,
} from './plan-change-stand';
import { NO_PAUSE_MARKS, pauseOf } from './pause-dates';
import { planChangeIn, requestOf, type Target } from './plan-change-request';
import { isTimeBefore } from './pause-refusals';
import { askAboutPause, removalOf } from './plan-pause';

/** Something else is still under way for the customer who pays, and may undo what we do now. */
const NOT_CANCELLED_YET_MESSAGE =
  'Something else is still being finished for this plan, so it was not cancelled yet. Try again in a few minutes.';

/** The one request to Stripe, and how its result looks there. */
interface Ending {
  ask: (plan: PlanInStripe, removed?: Target) => Promise<Answer<unknown>>;
  isDone: (plan: PlanInStripe) => boolean;
}

/**
 * What an ending plan says of the change that was planned for its end and had to go, so that the
 * customer hears of it when they keep the plan after all. Taken off again then. Nothing to say, and
 * nothing to take off: no marks. A plan that ends already keeps what it says.
 */
export function removedChangeMarks(
  { metadata, cancelAtPeriodEnd }: Pick<PlanInStripe, 'metadata' | 'cancelAtPeriodEnd'>,
  { isEnding, removed }: { isEnding: boolean; removed?: Target }
): { removedChange: string } | undefined {
  if (isEnding && removed) return { removedChange: removed.priceId };
  const isStale = !!metadata?.removedChange && !(isEnding && cancelAtPeriodEnd);
  return isStale ? { removedChange: '' } : undefined;
}

/** Asks, and believes what Stripe shows afterwards: an answer can be lost on its way. */
async function askAndRead(
  stripe: PlanChangeStripe,
  { plan, noteAsked }: Free,
  { ask, isDone }: Ending,
  removed?: Target
): Promise<PlanInStripe> {
  await noteAsked();
  return readAfter(stripe, plan.id, await ask(plan, removed), isDone);
}

/**
 * Stripe does not end a plan at the period's end while another change is planned for it, so that goes
 * first. Should the ending fail, it is put back. While nobody knows whether it did, it is not: whoever
 * finds the row afterwards does that.
 */
async function endAfterPlanned(
  stripe: PlanChangeStripe,
  ending: Ending,
  step: Free
): Promise<PlanInStripe> {
  const { plan } = step;
  const planned = plannedOf(plan);
  try {
    const free = await removeFirst(stripe, step);
    return await askAndRead(stripe, { ...step, plan: free }, ending, planned);
  } catch (error) {
    if (error instanceof NotConfirmedError) throw error;
    const { id: subscriptionId, itemId = '' } = plan;
    const before = { subscriptionId, itemId, ...targetOf(plan), prorationDate: 0, planned };
    if (await restorePlanned(stripe, before, step)) throw error;
    const message = error instanceof Error ? error.message : '';
    return refusal({ status: 'refused', plannedLost: true }, message);
  }
}

/** Earlier work that charges nothing, whose end nobody knows yet. */
function isWorkUnclear(row: OpenAttempt | null): boolean {
  if (!row?.askedAt || row.workedOnUntil > dbTime()) return false;
  const change = planChangeIn(row.request);
  return !!change && isFreeWork(change);
}

/** A payment that is not over, and nobody works on it: it waits for the bank, or its end is not known. */
function isPaymentOpen(row: OpenAttempt | null): row is OpenAttempt {
  if (!row?.askedAt || row.workedOnUntil > dbTime()) return false;
  const change = planChangeIn(row.request);
  // Work that charges nothing is clear in a few minutes.
  return !change || !isFreeWork(change);
}

/**
 * An open payment holds the workspace for up to a day, and the next bill may come first. So the plan
 * is set to end all the same, once no request can be on its way any more: only whoever pays has to be
 * free. The row stays open: nothing else is charged, and should the payment show up, we are told.
 */
async function endBesidePayment(
  db: Db,
  stripe: PlanChangeStripe,
  ending: Ending,
  { row, plan }: { row: OpenAttempt; plan: PlanInStripe }
): Promise<PlanInStripe> {
  // The lock waits for a request without an answer, but only for one of this customer.
  if (isWithin(IN_FLIGHT_MS, row.askedAt) && row.stripeCustomerId !== plan.customerId) {
    refuse(NOT_CANCELLED_YET_MESSAGE);
  }
  const { id, tenantId, workedOnUntil } = row;
  const change = planChangeIn(row.request);
  if (change) {
    const { count } = await db.billingCheckoutAttempt.updateMany({
      where: { id, tenantId, state: 'ASKING', workedOnUntil },
      data: { request: requestOf({ ...change, endedMeanwhile: true }) },
    });
    if (count === 0) return refuse(NOT_CANCELLED_YET_MESSAGE);
  }
  const now = await readPlan(stripe, plan.id);
  const nothing = async () => {};
  const free = { plan: now, attemptId: `${id}-end`, keepHold: nothing, noteAsked: nothing };
  return endAfterPlanned(stripe, ending, free);
}

/**
 * Whether a pause has yet to begin, with time left for a request before the bill it skips first. The
 * plan Stripe returns says whether that bill is made already. Without the pause it would be charged.
 */
function isPauseAhead(plan: PlanInStripe, now = new Date()): boolean {
  const pause = pauseOf(plan, now);
  if (pause?.state !== 'planned' || !pause.from) return false;
  return isTimeBefore(pause.from, now) && plan.currentPeriodEnd <= pause.from;
}

/** The bill came too near while the request was made ready. Nothing was sent. */
class PauseStaysError extends Error {}

/**
 * Sets the plan to end together with a pause that was to begin then: one request, so that there is
 * no moment in which the next bill would be taken. That pause does not count as used.
 */
function endWithPause(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder,
  isDone: Ending['isDone']
): Promise<PlanInStripe> {
  const options = { metadata: NO_PAUSE_MARKS, cancelAtPeriodEnd: true } as const;
  const work = (free: Free) =>
    askAboutPause(stripe, free, {
      send: (idempotencyKey) => stripe.endPause(free.plan.id, { ...options, idempotencyKey }),
      isDone,
      check: () => {
        if (!isPauseAhead(free.plan)) throw new PauseStaysError();
      },
    });
  return underLock(db, stripe, order, { work, isDone, pause: removalOf(order.plan) });
}

/**
 * Ends the plan, at the end of the paid period or at once. A pause that is about to begin, or has
 * begun, stays on: it keeps the bill of that day from being charged.
 */
export async function endPlan(...of: Parameters<typeof endNow>): Promise<PlanInStripe> {
  return endNow(...of).catch((error: unknown) => {
    if (error instanceof CustomerBusyError) return refuse(NOT_CANCELLED_YET_MESSAGE);
    throw error;
  });
}

async function endNow(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder,
  how: { ask: Ending['ask']; atPeriodEnd: boolean }
): Promise<PlanInStripe> {
  const { plan, tenantId } = order;
  const { ask, atPeriodEnd } = how;
  const aim = { kind: atPeriodEnd ? 'end' : 'endNow' } as const;
  const isDone = (now: PlanInStripe) => isFreeDone(now, aim);
  const ending = { ask, isDone };
  const work = (free: Free) => endAfterPlanned(stripe, ending, free);
  if (atPeriodEnd && isPauseAhead(plan)) {
    try {
      return await endWithPause(db, stripe, order, isDone);
    } catch (error) {
      if (!(error instanceof PauseStaysError)) throw error;
      return endNow(db, stripe, { ...order, plan: await readPlan(stripe, plan.id) }, how);
    }
  }
  try {
    return await underLock(db, stripe, order, { work, isDone, aim, endsPlanned: true });
  } catch (error) {
    if (error instanceof NotConfirmedError) throw error;
    const row = await openRow(db, tenantId);
    if (isWorkUnclear(row)) refuse(NOT_CANCELLED_YET_MESSAGE);
    if (!isPaymentOpen(row)) throw error;
    const beside = () => endBesidePayment(db, stripe, ending, { row, plan });
    return underCustomerLock(db, plan.customerId, beside);
  }
}

/** The customer keeps a plan that was set to end. */
export function keepGoing(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder,
  ask: Ending['ask']
): Promise<PlanInStripe> {
  const aim = { kind: 'goOn' } as const;
  const isDone = (plan: PlanInStripe) => isFreeDone(plan, aim);
  const work = (free: Free) => askAndRead(stripe, free, { ask, isDone });
  return underLock(db, stripe, order, { work, isDone, aim });
}
