/**
 * Ending a pause while it runs (#1697): the customer pays a full month today, their billing day moves
 * to today, and the plan is on again once that is paid.
 *
 * Stripe makes no bill for a paused plan, so the pause goes off first and the payment follows. Between
 * the two nothing may be charged that nobody agreed to. So:
 *
 * - The row is written before anything is sent. One attempt keeps its id through every reload, second
 *   tab, second administrator and restart; the id is the key at Stripe and the name the plan gets with
 *   the payment. Its plan and bills are read before anything is sent again.
 * - Without a payment the pause is put back, by the one who asked or by the next look.
 * - Only now does Stripe say what the month costs. When the customer was shown another amount, they are
 *   told this one and asked again.
 * - The plan's own card goes first. After a refusal another one may pay, as for a change of plan: it is
 *   on the plan only until this payment is over. It is not touched before the price is right: Stripe
 *   takes no card back that was removed, and the customer would have to type it again.
 * - It does not begin shortly before a bill that the pause skips: the payment may wait at the bank for
 *   nearly a day, and by then the pause has to be on again.
 */

import { randomUUID } from 'node:crypto';
import {
  PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE,
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PLAN_CHANGE_AT_BANK_MESSAGE,
  PRICE_CHANGED_MESSAGE,
} from '@intelliflow/validators';
import { BEFORE_RENEWAL_MS, dayOf } from './before-renewal';
import {
  hold,
  mayHaveCharged,
  namesOf,
  refuse,
  valueOf,
  type Db,
  type Held,
} from './one-subscription';
import { pauseOf, secondsOf } from './pause-dates';
import type { MonthPrice } from './pause-price';
import { cannot } from './pause-refusals';
import { turnPauseOff } from './pause-switch';
import { cardsFor, type OwnCard } from './plan-change-cards';
import {
  afterError,
  changeOf,
  clearTheWay,
  inTurn,
  lock,
  planToChange,
  plannedOf,
  putCardOn,
  refuseWithoutRefusal,
  whenFree,
  withChoice,
  writeRequest,
  type CardChoice,
} from './plan-change';
import { charge, conclude, endRefused, refusal, refusedMessageOf } from './plan-change-payment';
import {
  readPlan,
  targetOf,
  type ChangeOutcome,
  type PlanChangeStripe,
  type PlanInStripe,
  type PlanOrder,
} from './plan-change-stand';
import type { PlanChange, ResumeWork } from './plan-change-request';
import { whyByHand } from './unsupported';

export const RESUME_ENDING_MESSAGE = 'Your plan is set to end. Keep it first, then resume it.';
export const RESUME_CLOSING_MESSAGE =
  "We are still closing this month's bill. Try again in about an hour.";

export interface MonthShown {
  amount: number;
  currency: string;
}

/** The page had no amount to show. Stripe has no such currency, so it is the price of nothing. */
const NONE_SHOWN: MonthShown = { amount: 0, currency: '' };

/** Nothing was charged and the plan is still paused: this is what the month costs. */
export interface PriceChanged {
  status: 'price_changed';
  month: MonthPrice & { currency: string };
}

/** Why the pause cannot be ended now, or null. */
export function whyNoResume(plan: PlanInStripe, now = new Date()): string | null {
  const pause = pauseOf(plan, now);
  if (pause?.state !== 'running') return PLAN_CHANGED_MEANWHILE_MESSAGE;
  // Nobody here knows when a pause that was made at Stripe by hand is to end.
  if (!pause.until) return PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE;
  if (plan.cancelAtPeriodEnd) return RESUME_ENDING_MESSAGE;
  const byHand = whyByHand(plan);
  if (byHand) return byHand;
  const { currentPeriodEnd: next } = plan;
  if (next.getTime() - now.getTime() < BEFORE_RENEWAL_MS) {
    return next >= pause.until
      ? `Your plan starts again on ${dayOf(pause.until)} by itself.`
      : `Your next month starts on ${dayOf(next)}. You can resume after that day.`;
  }
  if (plan.hasPendingUpdate) return PLAN_CHANGE_AT_BANK_MESSAGE;
  const { status, givenBack, note } = plan.latestInvoice ?? {};
  // A note without the money: a person settles that bill, and nothing else waits for it.
  return status === 'void' || givenBack || note ? null : RESUME_CLOSING_MESSAGE;
}

function refuseResume(plan: PlanInStripe): void {
  const why = whyNoResume(plan);
  if (why) cannot(why);
}

/** The same once more under the lock. Another bill since then means that the pause has moved on. */
function refuseMoved(plan: PlanInStripe, { billBefore }: ResumeWork): void {
  refuseResume(plan);
  if (plan.latestInvoice?.id !== billBefore) refuse(PLAN_CHANGED_MEANWHILE_MESSAGE);
}

function workOf(
  { metadata = {}, currentPeriodEnd, latestInvoice }: PlanInStripe,
  id: string,
  { amount, currency }: MonthShown
): ResumeWork {
  return {
    ...{ kind: 'resume', id, of: metadata.pauseId, amount, currency },
    ...{ from: Number(metadata.pauseFrom), until: Number(metadata.pauseUntil) },
    renewsAt: secondsOf(currentPeriodEnd),
    billBefore: latestInvoice?.id ?? '',
  };
}

/** What the month costs now that the pause is off. `total` is the bill before credit. */
async function priceNow(stripe: PlanChangeStripe, planId: string) {
  const { amountDue: amount, total, currency } = valueOf(await stripe.previewNewPeriod(planId));
  return { month: { amount, fromCredit: Math.max(0, total - amount), currency }, total };
}

const isSamePrice = (a: MonthShown, b: MonthShown) =>
  a.amount === b.amount && a.currency === b.currency;

type ResumeChange = PlanChange & { pause: ResumeWork };

/** Pays the new month the customer confirmed, at that amount or not at all. */
export async function resumePlan(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder & CardChoice,
  shown: MonthShown | null
): Promise<ChangeOutcome | PriceChanged> {
  if (!pauseOf(order.plan)) refuse(PLAN_CHANGED_MEANWHILE_MESSAGE);
  const expected = shown ?? NONE_SHOWN;
  const { otherCard } = order;
  const backup = otherCard ? undefined : order.own;
  const id = randomUUID();
  const changeFrom = (plan: PlanInStripe): ResumeChange => ({
    ...changeOf(plan, targetOf(plan), secondsOf(new Date())),
    ...(otherCard && { otherCard, refusedBefore: true }),
    pause: workOf(plan, id, expected),
  });
  const { earlier, started } = await whenFree(db, order, async () => {
    const wanted = changeFrom(order.plan);
    const ended = await clearTheWay(db, stripe, order, { wanted, backup });
    if (ended) return { earlier: ended };
    if (otherCard) await refuseWithoutRefusal(db, order, wanted);
    // An attempt that was open until now has left a bill of its own.
    const plan = await readPlan(stripe, order.plan.id);
    refuseResume(plan);
    const change = await withChoice(stripe, order, changeFrom(plan));
    return { started: { plan, change, held: await lock(db, order, change, id) } };
  });
  if (earlier) return earlier;
  const { held } = started;
  return inTurn(db, held, () => payForMonth(db, stripe, order, { ...started, expected, backup }));
}

async function payForMonth(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder & CardChoice,
  started: {
    plan: PlanInStripe;
    held: Held;
    change: ResumeChange;
    expected: MonthShown;
    backup?: OwnCard;
  }
): Promise<ChangeOutcome | PriceChanged> {
  const { plan, held, expected, backup } = started;
  const { otherCard } = order;
  let { change } = started;
  const keepHold = () => hold(db, held);
  let other: PriceChanged['month'] | undefined;
  try {
    const now = await planToChange(db, stripe, held, plan);
    refuseMoved(now, change.pause);
    change = { ...change, planned: plannedOf(now) };
    await keepHold();
    const cards = otherCard ? await cardsFor(stripe, now, { ...order, otherCard }) : undefined;
    await keepHold();
    await turnPauseOff(stripe, plan.id, keepHold);
    await keepHold();
    const { month, total } = await priceNow(stripe, plan.id);
    if (!isSamePrice(month, expected)) {
      other = month;
      refuse(PRICE_CHANGED_MESSAGE);
    }
    await keepHold();
    change = { ...change, cards, confirmedTotal: total };
    if (cards) await putCardOn(db, stripe, held, { plan: now, change });
    else await writeRequest(db, held, change);
  } catch (error) {
    // Stripe was not asked to charge anything yet.
    const ended = await endRefused(db, stripe, held, afterError(change, error));
    const isLeft = ended.pauseLeft || ended.cardStays || ended.typedStays;
    if (other && !isLeft) return { status: 'price_changed', month: other };
    if (!isLeft) throw error;
    return refusal(ended, error instanceof Error ? error.message : '');
  }
  const ended = await mayHaveCharged(namesOf(held), async () => {
    await charge(db, stripe, held, change);
    return conclude(db, stripe, held, change, backup);
  });
  return ended.status === 'refused' ? refusal(ended, refusedMessageOf(change)) : ended;
}
