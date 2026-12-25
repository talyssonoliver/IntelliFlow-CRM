/**
 * Which Stripe price belongs to which plan.
 *
 * The configured prices (STRIPE_PRICE_<TIER>_<CYCLE>) are the one record of it, read in both
 * directions: checkout and plan changes go from plan to price, the webhook goes from the price that
 * was paid back to the plan. A label on the Stripe price was read before, and ours never had it, so
 * a customer could pay and stay on the trial (#1237).
 */

import { TRPCError } from '@trpc/server';
import { PLAN_TIERS, type PlanTier } from '@intelliflow/domain';
import { PLAN_NOT_SOLD_MESSAGE } from '@intelliflow/validators';

/**
 * Map (planId, billingCycle) to the real Stripe price ID from environment
 * variables. Throws clearly if the required env var is missing so a mis-config
 * surfaces at request time rather than silently passing a synthetic ID to Stripe.
 *
 * planId  must be one of: starter | professional | enterprise | custom (case-insensitive)
 * billingCycle must be: monthly | annual
 *
 * Env var pattern: STRIPE_PRICE_<TIER>_<CYCLE> e.g. STRIPE_PRICE_STARTER_MONTHLY
 */
export function resolvePriceId(planId: string, billingCycle: 'monthly' | 'annual'): string {
  const tier = planId.toUpperCase();
  const cycle = billingCycle.toUpperCase();
  const envKey = `STRIPE_PRICE_${tier}_${cycle}`;
  const priceId = process.env[envKey];
  if (!priceId) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: `Stripe price not configured. Missing environment variable: ${envKey}`,
    });
  }
  return priceId;
}

/**
 * Reverse of resolvePriceId: the plan tier a configured Stripe price ID belongs to, or
 * undefined when the price is not one of the STRIPE_PRICE_<TIER>_<CYCLE> env prices.
 * A price that is no longer sold stays known through STRIPE_PRICE_<TIER>_OLD (ids, comma-separated):
 * customers keep paying it, and may approve a payment for it after it was replaced. So this only
 * recognises a plan someone has: `isPriceSold` says whether a price may be chosen.
 */
export function planTierForPriceId(priceId: string): PlanTier | undefined {
  return PLAN_TIERS.find((tier) => {
    const old = process.env[`STRIPE_PRICE_${tier}_OLD`] ?? '';
    return isSoldAs(tier, priceId) || old.split(',').some((id) => id.trim() === priceId);
  });
}

function isSoldAs(tier: PlanTier, priceId: string): boolean {
  return ['MONTHLY', 'ANNUAL'].some((cycle) => {
    const configured = process.env[`STRIPE_PRICE_${tier}_${cycle}`];
    return !!configured && configured === priceId;
  });
}

/** The period a configured price is paid for, or undefined for one that is no longer sold. */
export function billingCycleForPriceId(priceId: string): 'monthly' | 'annual' | undefined {
  return (['monthly', 'annual'] as const).find((cycle) =>
    PLAN_TIERS.some(
      (tier) => process.env[`STRIPE_PRICE_${tier}_${cycle.toUpperCase()}`] === priceId
    )
  );
}

/** Whether a plan is sold at this price today. One that is no longer sold can be kept, not chosen. */
export function isPriceSold(priceId: string): boolean {
  return PLAN_TIERS.some((tier) => isSoldAs(tier, priceId));
}

/**
 * The price to sell a plan at, refused when paying it would not lead back to that plan (two plans
 * configured with one price): the customer would pay and get something else, or nothing.
 */
export function sellablePriceId(planId: string, billingCycle: 'monthly' | 'annual'): string {
  const priceId = resolvePriceId(planId, billingCycle);
  if (planTierForPriceId(priceId) !== planId.toUpperCase()) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: PLAN_NOT_SOLD_MESSAGE,
    });
  }
  return priceId;
}

/** The parts of a Stripe subscription price the webhook sends. */
export interface PaidPrice {
  id?: string;
  metadata?: Record<string, string>;
}

/**
 * The plan a paid price stands for: the configured price, or else a valid `planTier` label on the
 * price (one made by hand in Stripe).
 */
export function planTierOfPaidPrice(price: PaidPrice | undefined): PlanTier | undefined {
  const label = price?.metadata?.planTier?.toUpperCase();
  return (
    (price?.id ? planTierForPriceId(price.id) : undefined) ??
    PLAN_TIERS.find((tier) => tier === label)
  );
}

/**
 * Whether a subscription event means the plan is in use and may be switched on. An `incomplete`
 * one was never paid, and one that ended or is overdue must not grant anything.
 */
export function grantsPlan(eventType: string, status: string): boolean {
  return (
    (eventType === 'customer.subscription.created' ||
      eventType === 'customer.subscription.updated') &&
    (status === 'active' || status === 'trialing')
  );
}
