/**
 * The last day before a plan renews (#1697).
 *
 * A change that is paid now first takes away what is planned for the end of the period, or puts
 * another card on the plan. Both come back when the change fails, and must be back before the plan
 * renews: otherwise the smaller plan the customer asked for is lost for a whole period, or the
 * renewal is charged to the wrong card.
 */

import { TRPCError } from '@trpc/server';

const HOUR_MS = 60 * 60_000;

/**
 * The longest a change can stay open is a day after a failure at Stripe, a few minutes for a request
 * on its way, and an hour until the next look at it. The rest is time to spare.
 */
export const BEFORE_RENEWAL_MS = 26 * HOUR_MS;

interface Renewing {
  currentPeriodEnd: Date;
  plannedChange?: unknown;
}

const isNear = ({ currentPeriodEnd }: Renewing, now: Date): boolean =>
  currentPeriodEnd.getTime() - now.getTime() <= BEFORE_RENEWAL_MS;

/** A day in the customer's words. The plan is sold in the UK, and Stripe's times are in UTC. */
export const dayOf = (date: Date): string =>
  new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'Europe/London' }).format(date);

/** A smaller plan is about to start: it is not taken away for a change that may fail. */
export function refuseBeforePlanned(plan: Renewing, now = new Date()): void {
  if (!plan.plannedChange || !isNear(plan, now)) return;
  const day = dayOf(plan.currentPeriodEnd);
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: `The change you planned starts on ${day}. You can change your plan again after that day, or press Keep my plan in Billing first and change it now.`,
  });
}

/** The renewal charges the card that is on the plan, so another one must not be there by then. */
export function refuseOtherCard(plan: Renewing, now = new Date()): void {
  if (!isNear(plan, now)) return;
  const day = dayOf(plan.currentPeriodEnd);
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: `Your plan renews on ${day}, so another card cannot pay for this change now. Nothing was charged. Try again after that day.`,
  });
}
