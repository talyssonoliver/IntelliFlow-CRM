/**
 * What a plan change costs and when it happens, worked out from Stripe's own prices (#1697). The
 * page shows this, and the server works it out again before anything is charged: a change is made at
 * the price the customer saw, or not at all.
 */

import { TRPCError } from '@trpc/server';
import type { PlanTier } from '@intelliflow/domain';
import {
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PRICE_CHANGED_MESSAGE,
  PRICE_UNREADABLE_MESSAGE,
  type ShownPlanChange,
  type ShownPrice,
} from '@intelliflow/validators';
import type { Answer, StripeFailure } from './one-subscription';
import type { PlanInStripe } from './plan-change-stand';
import type { Target } from './plan-change-request';
import { planTierForPriceId } from './plan-price';
import { refuseByHand } from './unsupported';

export interface PriceInStripe {
  unitAmount: number | null;
  currency: string;
  billingCycle?: 'monthly' | 'annual';
}

export interface OfferStripe {
  getPrice(priceId: string): Promise<Answer<PriceInStripe>>;
  previewPlanChange(
    subscriptionId: string,
    change: Target & { itemId: string; prorationDate: number }
  ): Promise<Answer<{ amountDue: number; total: number; currency: string; hasOneOff?: true }>>;
  /** One full period of the target, with the discounts the subscription has. */
  previewNextPeriod(
    subscriptionId: string,
    target: Target & { itemId: string }
  ): Promise<Answer<{ total: number; currency: string; hasOneOff?: true }>>;
}

export interface Offer extends Omit<ShownPlanChange, 'replaces'> {
  /** `none`: the workspace has this plan already. */
  kind: 'now' | 'later' | 'none';
  /** The day a later change starts. */
  at: Date | null;
  billingCycle?: 'monthly' | 'annual';
  /** Today's bill before the customer's credit. The card pays `amountToday` of it. */
  total: number;
  /** What the credit pays of it, unless another bill of the same customer uses it first. */
  fromCredit: number;
  /** What is left of the old plan beyond today's price. It pays for the next bills. */
  credit: number;
}

/** When a change happens, and what it moves to. */
interface Kind {
  kind: Offer['kind'];
  currency: string;
  billingCycle?: 'monthly' | 'annual';
}

type Changeable = PlanInStripe & { billingCycle?: 'monthly' | 'annual' };

/** How much a plan includes. A price that is no plan of ours counts as the least. */
const RANK: Partial<Record<PlanTier, number>> = {
  STARTER: 1,
  PROFESSIONAL: 2,
  ENTERPRISE: 3,
  CUSTOM: 4,
};
const rankOf = (priceId: string) => RANK[planTierForPriceId(priceId) ?? 'PARTNER_FREE'] ?? 0;

/**
 * More plan or a longer period starts now; less waits for the end of the paid period. The plan counts
 * first, then the period, then the quantity a plan was given by hand. Between two prices of the same plan, as
 * when an old price is given up, the dearer one starts now.
 */
export function kindOfChange(
  plan: Changeable,
  target: Target,
  billingCycle?: 'monthly' | 'annual',
  dearerBy = 0
): Offer['kind'] {
  const longer = (cycle?: string) => (cycle === 'annual' ? 1 : 0);
  const steps = [
    rankOf(target.priceId) - rankOf(plan.priceId),
    longer(billingCycle) - longer(plan.billingCycle),
    target.quantity - plan.quantity,
    dearerBy,
  ];
  const first = steps.find((step) => step !== 0) ?? 0;
  if (first === 0 && target.priceId === plan.priceId) return 'none';
  return first < 0 ? 'later' : 'now';
}

function answerOf<T>(answer: Answer<T>): T {
  if (!answer.isFailure) return answer.value as T;
  const { code, message } = (('error' in answer && answer.error) || {}) as Partial<StripeFailure>;
  // Stripe read the question and cannot answer it: the plan is not the one the page was made for.
  if (code === 'STRIPE_INVALID_REQUEST') return priceChanged();
  console.error('[Billing] Stripe gave no price', { code, message });
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: PRICE_UNREADABLE_MESSAGE });
}

function priceChanged(): never {
  throw new TRPCError({ code: 'CONFLICT', message: PRICE_CHANGED_MESSAGE });
}

/** The list price of one billing period, in Stripe, now. */
async function priceOf(stripe: Pick<OfferStripe, 'getPrice'>, { priceId, quantity }: Target) {
  const { unitAmount, currency, billingCycle } = answerOf(await stripe.getPrice(priceId));
  if (unitAmount === null) return priceChanged();
  return { amount: unitAmount * quantity, currency, billingCycle };
}

/** Whether a change starts now or later. No amount is worked out for it. */
export async function kindFor(
  stripe: Pick<OfferStripe, 'getPrice'>,
  plan: Changeable,
  target: Target
): Promise<Kind> {
  const { amount, currency, billingCycle } = await priceOf(stripe, target);
  const samePlan = rankOf(target.priceId) === rankOf(plan.priceId);
  const isOtherPrice = samePlan && target.priceId !== plan.priceId;
  const isOnlyPrice =
    isOtherPrice && billingCycle === plan.billingCycle && target.quantity === plan.quantity;
  const dearerBy = isOnlyPrice ? amount - (await priceOf(stripe, plan)).amount : 0;
  return { kind: kindOfChange(plan, target, billingCycle, dearerBy), currency, billingCycle };
}

/**
 * Every amount is Stripe's own preview for this subscription: its period, seats and discounts. When
 * one cannot be read there is no offer, rather than one with a number that may be wrong.
 */
export async function offerFor(
  stripe: OfferStripe,
  plan: Changeable,
  target: Target,
  prorationDate: number
): Promise<Offer> {
  const price = await kindFor(stripe, plan, target);
  const { kind } = price;
  const at = kind === 'later' ? plan.currentPeriodEnd : null;
  const none = {
    ...price,
    amount: 0,
    prorationDate,
    amountToday: 0,
    total: 0,
    fromCredit: 0,
    credit: 0,
    at,
  };
  if (kind === 'none') return none;
  // A trial is not in the steps we plan, so planning one would end it.
  const isTrialLost = kind === 'later' && plan.status === 'trialing';
  refuseByHand(plan, isTrialLost ? ['a trial'] : []);
  const { itemId } = plan;
  if (!itemId) return priceChanged();
  // Asked together: the lock is held for three calls in a row, not for four.
  const [whole, today] = await Promise.all([
    stripe.previewNextPeriod(plan.id, { ...target, itemId }),
    kind === 'now' && stripe.previewPlanChange(plan.id, { ...target, itemId, prorationDate }),
  ]);
  const next = answerOf(whole);
  if (next.hasOneOff) refuseByHand(plan, ['something added to its next bill']);
  if (next.currency !== price.currency) return priceChanged();
  const offer = { ...none, amount: Math.max(0, next.total) };
  if (!today) return offer;
  const { amountDue, total, currency } = answerOf(today);
  if (currency !== price.currency) return priceChanged();
  const fromCredit = Math.max(0, total - amountDue);
  return { ...offer, amountToday: amountDue, total, fromCredit, credit: Math.max(0, -total) };
}

/** An amount is good for as long as a page is likely to stay open. */
const SHOWN_FOR_S = 60 * 60;
const CLOCKS_DIFFER_BY_S = 60;

function isRecent(prorationDate: number): boolean {
  const age = Date.now() / 1000 - prorationDate;
  return age <= SHOWN_FOR_S && age >= -CLOCKS_DIFFER_BY_S;
}

/** Refuses a change that would start at another time than the customer saw. */
export function refuseOtherStart(kind: Offer['kind'], shown: ShownPlanChange | undefined): void {
  if (shown?.kind === undefined || shown.kind === kind) return;
  throw new TRPCError({ code: 'CONFLICT', message: PLAN_CHANGED_MEANWHILE_MESSAGE });
}

/** Whether the page said all that is compared here. One from before it had to did not. */
const isComplete = ({ replaces, kind, at }: ShownPlanChange) =>
  replaces !== undefined && kind !== undefined && at !== undefined;

/** Refuses, before anything is charged, an offer that is not the one the customer saw. */
export function refuseOtherPrice(offer: Offer, shown: ShownPlanChange | undefined): void {
  if (!shown || !isComplete(shown) || !isRecent(shown.prorationDate)) return priceChanged();
  const isSameDay = offer.at?.getTime() === shown.at?.getTime();
  refuseOtherStart(isSameDay ? offer.kind : 'none', shown);
  const same =
    offer.amount === shown.amount &&
    offer.currency === shown.currency &&
    offer.amountToday === shown.amountToday;
  if (!same) priceChanged();
}

/** The same for a first purchase. A promotion code only makes it cheaper than what was shown. */
export async function refuseOtherCheckoutPrice(
  stripe: Pick<OfferStripe, 'getPrice'>,
  purchase: { priceId: string; billingCycle: 'monthly' | 'annual' },
  shown: ShownPrice | undefined
): Promise<number> {
  // A page from before the price had to be sent: nothing is charged, and it is loaded again.
  if (!shown) return priceChanged();
  const price = await priceOf(stripe, { priceId: purchase.priceId, quantity: 1 });
  const same =
    price.amount === shown.amount &&
    price.currency === shown.currency &&
    price.billingCycle === purchase.billingCycle;
  return same ? price.amount : priceChanged();
}
