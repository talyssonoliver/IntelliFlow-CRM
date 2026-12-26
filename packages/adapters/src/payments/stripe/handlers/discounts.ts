/**
 * What makes a bill of a subscription cheaper than its price (#1697): the discounts of the plan and of
 * its customer, with the moment each one ends, and the customer's credit.
 */

import { Result, DomainError } from '@intelliflow/domain';
import type { StripeConfig } from '../types';
import { StripeConnectionError } from '../errors';
import { makeRequest } from '../http-client';

export interface PlanDiscount {
  percentOff?: number;
  /** In the currency's smallest unit. */
  amountOff?: number;
  currency?: string;
  /** Good for one bill only, whenever that is made. */
  isOnce: boolean;
  /** The first moment without it. */
  endsAt?: Date;
}

export interface PlanReductions {
  /** In the order in which Stripe takes them off. */
  ofPlan: PlanDiscount[];
  /** Counts while the plan has none of its own. */
  ofCustomer: PlanDiscount[];
  /** The customer's balance with us, in the smallest unit: less than zero is credit. */
  balance: number;
}

interface StripeDiscount {
  end?: number | null;
  coupon?: {
    percent_off?: number | null;
    amount_off?: number | null;
    currency?: string | null;
    duration?: string;
  } | null;
}

/** Undefined for one that Stripe did not write out, such as its bare id. */
function mapDiscount(given: string | StripeDiscount): PlanDiscount | undefined {
  const { coupon, end } = typeof given === 'string' ? {} : given;
  if (!coupon) return undefined;
  return {
    percentOff: coupon.percent_off ?? undefined,
    amountOff: coupon.amount_off ?? undefined,
    currency: coupon.currency?.toUpperCase(),
    isOnce: coupon.duration === 'once',
    endsAt: end ? new Date(end * 1_000) : undefined,
  };
}

function mapDiscounts(given: (string | StripeDiscount)[]): PlanDiscount[] {
  const discounts = given.flatMap((one) => mapDiscount(one) ?? []);
  if (discounts.length === given.length) return discounts;
  throw new Error('Stripe did not say what a discount takes off');
}

interface StripeCustomer {
  balance?: number;
  discount?: string | StripeDiscount | null;
}

/** Asked on its own: only the price of a later bill depends on when a discount ends. */
export async function getReductions(
  config: StripeConfig,
  subscriptionId: string
): Promise<Result<PlanReductions, DomainError>> {
  try {
    const query = new URLSearchParams({ 'expand[0]': 'discounts', 'expand[1]': 'customer' });
    const response = await makeRequest(config, 'GET', `/subscriptions/${subscriptionId}?${query}`);
    if (response.isFailure) return Result.fail(response.error);
    const { discounts, customer } = response.value;
    const { balance, discount } = (customer ?? {}) as StripeCustomer;
    if (balance === undefined) throw new Error('Stripe did not say what the customer has left');
    return Result.ok({
      ofPlan: mapDiscounts((discounts ?? []) as (string | StripeDiscount)[]),
      ofCustomer: mapDiscounts(discount ? [discount] : []),
      balance,
    });
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}
