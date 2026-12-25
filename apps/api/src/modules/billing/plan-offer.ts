/**
 * What a plan change costs and when it happens, worked out from Stripe's own prices (#1697). The
 * page shows this, and the server works it out again before anything is charged: a change is made at
 * the price the customer saw, or not at all.
 */

import { TRPCError } from '@trpc/server';
import type { PlanTier } from '@intelliflow/domain';
import {
  PRICE_CHANGED_MESSAGE,
  type ShownPlanChange,
  type ShownPrice,
} from '@intelliflow/validators';
import type { Answer, StripeFailure } from './one-subscription';
import type { PlanInStripe } from './plan-change';
import type { Target } from './plan-change-request';
import { planTierForPriceId } from './plan-price';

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
  ): Promise<Answer<{ amountDue: number; total: number; currency: string }>>;
}

export interface Offer extends ShownPlanChange {
  /** `none`: the workspace has this plan already. */
  kind: 'now' | 'later' | 'none';
  billingCycle?: 'monthly' | 'annual';
  /** What is left of the old plan beyond today's price. It pays for the next bills. */
  credit: number;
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
 * More plan, a longer period or more seats start now; less waits for the end of the paid period.
 * The plan counts first, then the period, then the seats.
 */
export function kindOfChange(
  plan: Changeable,
  target: Target,
  billingCycle?: 'monthly' | 'annual'
): Offer['kind'] {
  const longer = (cycle?: string) => (cycle === 'annual' ? 1 : 0);
  const steps = [
    rankOf(target.priceId) - rankOf(plan.priceId),
    longer(billingCycle) - longer(plan.billingCycle),
    target.quantity - plan.quantity,
  ];
  const first = steps.find((step) => step !== 0) ?? 0;
  if (first === 0) return 'none';
  return first > 0 ? 'now' : 'later';
}

function answerOf<T>(answer: Answer<T>): T {
  if (!answer.isFailure) return answer.value as T;
  const { code, message } = (('error' in answer && answer.error) || {}) as Partial<StripeFailure>;
  // Stripe read the question and cannot answer it: the plan is not the one the page was made for.
  if (code === 'STRIPE_INVALID_REQUEST') return priceChanged();
  throw new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: message ?? 'Stripe did not answer',
  });
}

function priceChanged(): never {
  throw new TRPCError({ code: 'CONFLICT', message: PRICE_CHANGED_MESSAGE });
}

/** What one billing period costs, in Stripe, now. */
async function priceOf(stripe: Pick<OfferStripe, 'getPrice'>, { priceId, quantity }: Target) {
  const { unitAmount, currency, billingCycle } = answerOf(await stripe.getPrice(priceId));
  if (unitAmount === null) return priceChanged();
  return { amount: unitAmount * quantity, currency, billingCycle };
}

export async function offerFor(
  stripe: OfferStripe,
  plan: Changeable,
  target: Target,
  prorationDate: number
): Promise<Offer> {
  const price = await priceOf(stripe, target);
  const kind = kindOfChange(plan, target, price.billingCycle);
  const offer = { ...price, kind, prorationDate, amountToday: 0, credit: 0 };
  if (kind !== 'now' || !plan.itemId) return offer;
  const { amountDue, total, currency } = answerOf(
    await stripe.previewPlanChange(plan.id, { ...target, itemId: plan.itemId, prorationDate })
  );
  if (currency !== price.currency) return priceChanged();
  return { ...offer, amountToday: amountDue, credit: Math.max(0, -total) };
}

/** An amount is good for as long as a page is likely to stay open. */
const SHOWN_FOR_S = 60 * 60;
const CLOCKS_DIFFER_BY_S = 60;

function isRecent(prorationDate: number): boolean {
  const age = Date.now() / 1000 - prorationDate;
  return age <= SHOWN_FOR_S && age >= -CLOCKS_DIFFER_BY_S;
}

/** Refuses, before anything is charged, an offer that is not the one the customer saw. */
export function refuseOtherPrice(offer: Offer, shown: ShownPlanChange | undefined): void {
  if (!shown || !isRecent(shown.prorationDate)) return priceChanged();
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
  shown: ShownPrice
): Promise<void> {
  const price = await priceOf(stripe, { priceId: purchase.priceId, quantity: 1 });
  const same =
    price.amount === shown.amount &&
    price.currency === shown.currency &&
    price.billingCycle === purchase.billingCycle;
  if (!same) priceChanged();
}
