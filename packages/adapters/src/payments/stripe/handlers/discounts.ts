/** The discounts of a subscription, with the day each one ends (#1697). */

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

/** Asked on its own: only the price of a later bill depends on when a discount ends. */
export async function getDiscounts(
  config: StripeConfig,
  subscriptionId: string
): Promise<Result<PlanDiscount[], DomainError>> {
  try {
    const query = new URLSearchParams({ 'expand[]': 'discounts' });
    const response = await makeRequest(config, 'GET', `/subscriptions/${subscriptionId}?${query}`);
    if (response.isFailure) return Result.fail(response.error);
    const given = (response.value.discounts ?? []) as (string | StripeDiscount)[];
    const discounts = given.flatMap((one) => mapDiscount(one) ?? []);
    if (discounts.length === given.length) return Result.ok(discounts);
    return Result.fail(new StripeConnectionError('Stripe did not say what a discount takes off'));
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}
