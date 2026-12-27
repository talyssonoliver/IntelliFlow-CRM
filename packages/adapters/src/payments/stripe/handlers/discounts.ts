/**
 * What makes a bill of a subscription cheaper than its price (#1697): the discounts of the plan and of
 * its customer, with the moment each one ends, and the customer's credit. And what makes it dearer.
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

/**
 * Whether the next bill of the customer, whatever it is for, takes an amount that somebody added by
 * hand. An item of a subscription goes on the bills of that one only.
 */
export async function hasWaitingItem(
  config: StripeConfig,
  customerId: string
): Promise<Result<boolean, DomainError>> {
  try {
    const query = new URLSearchParams({ customer: customerId, pending: 'true', limit: '100' });
    const response = await makeRequest(config, 'GET', `/invoiceitems?${query}`);
    if (response.isFailure) return Result.fail(response.error);
    const { data, has_more: hasMore } = response.value as {
      data?: { amount?: number; subscription?: string | null }[];
      has_more?: boolean;
    };
    if (!data) throw new Error('Stripe did not say what waits for the next bill');
    const counts = data.some(({ amount = 0, subscription }) => amount > 0 && !subscription);
    return Result.ok(counts || hasMore === true);
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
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
