/**
 * Turning a pause off and on again at Stripe while the payment that ends it is made (#1697): Stripe
 * makes no bill for a paused plan. The dates stay on the plan meanwhile, so it counts as paused until
 * that payment has gone through.
 */

import { TRPCError } from '@trpc/server';
import { alarm, failureOf, valueOf } from './one-subscription';
import { dateOf, marksOf, resumesAtFor } from './pause-dates';
import type { PlanChangeStripe, PlanInStripe } from './plan-change-stand';
import { hasEnded, type KeepHold } from './plan-change-cards';
import type { PlanChange } from './plan-change-request';

type Switch = Pick<PlanChangeStripe, 'getSubscription' | 'pauseSubscription' | 'endPause'>;

async function read(stripe: Switch, id: string, keepHold: KeepHold): Promise<PlanInStripe> {
  await keepHold();
  const plan = valueOf(await stripe.getSubscription(id));
  if (plan) return plan;
  throw new TRPCError({ code: 'NOT_FOUND', message: 'No active subscription found.' });
}

/** Stripe makes bills for the plan again. */
export async function turnPauseOff(stripe: Switch, id: string, keepHold: KeepHold): Promise<void> {
  if (!(await read(stripe, id, keepHold)).pauseCollection) return;
  const answer = await stripe.endPause(id, {});
  if (!(await read(stripe, id, keepHold)).pauseCollection) return;
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: failureOf(answer).message });
}

/**
 * The new month is paid, so no pause may be on: Stripe would skip the next bill. Says whether it is
 * so. Otherwise the row stays open and the next look tries again.
 */
export async function keepPauseOff(
  stripe: Switch,
  { pause, subscriptionId }: PlanChange,
  keepHold: KeepHold
): Promise<boolean> {
  if (pause?.kind !== 'resume') return true;
  try {
    await turnPauseOff(stripe, subscriptionId, keepHold);
    return true;
  } catch (error) {
    alarm('A plan is paid again and its pause could not be taken off', { subscriptionId }, error);
    return false;
  }
}

/** The new month was not paid: the pause goes on as it was. Says whether it does. */
export async function putPauseBack(
  stripe: Switch,
  { pause, subscriptionId }: PlanChange,
  keepHold: KeepHold
): Promise<boolean> {
  if (pause?.kind !== 'resume') return true;
  const until = dateOf(pause.until);
  const resumesAt = resumesAtFor(until);
  // Its last bill has been skipped already, and the next one is due on its day.
  if (resumesAt <= new Date()) return true;
  try {
    const now = await read(stripe, subscriptionId, keepHold);
    if (now.pauseCollection || hasEnded(now)) return true;
    const metadata = marksOf(pause.of, { from: dateOf(pause.from), until });
    const answer = await stripe.pauseSubscription(subscriptionId, resumesAt, { metadata });
    if ((await read(stripe, subscriptionId, keepHold)).pauseCollection) return true;
    throw new Error(failureOf(answer).message);
  } catch (error) {
    alarm('A pause could not be put back: the next bill would be taken', { subscriptionId }, error);
    return false;
  }
}
