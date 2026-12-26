/**
 * What a full month of the plan costs on a day that is not the next bill's (#1697): the first bill
 * after a pause, and the month that ends one today.
 *
 * While a plan is paused Stripe works out its next bill only, which is one that the pause skips, and a
 * discount can end between that day and the one asked for. So the month is counted here from the price,
 * the seats and the discounts of that day. The same sum has to give Stripe's own amount for the next
 * bill first. When it does not, or something of it cannot be read, there is no amount: none is better
 * than one that is not charged.
 *
 * What the customer has left with us pays first, and the card pays the rest. A bill that a pause skips
 * does not use that credit. It is read from the customer: a void bill looks as if it had.
 */

import type { Answer } from './one-subscription';
import type { PlanInStripe } from './plan-change';
import type { PriceInStripe } from './plan-offer';

interface Discount {
  percentOff?: number;
  amountOff?: number;
  currency?: string;
  /** Good for one bill only, so nobody can say which one that will be. */
  isOnce: boolean;
  endsAt?: Date;
}

/** Stripe's own preview of the plan's next bill. */
export interface NextBill {
  amountDue: number;
  /** Before the customer's credit. */
  total: number;
  currency: string;
}

/** What a month comes to. */
export interface MonthPrice {
  /** What the card pays. */
  amount: number;
  /** What the customer's credit pays before that. */
  fromCredit: number;
}

export interface MonthPriceStripe {
  /** Less than zero: the customer has credit. */
  getCustomer(customerId: string): Promise<Answer<{ balance: number } | null>>;
  getPrice(priceId: string): Promise<Answer<PriceInStripe>>;
  getDiscounts(subscriptionId: string): Promise<Answer<Discount[]>>;
}

function lessDiscount(amount: number, { percentOff = 0, amountOff = 0 }: Discount): number {
  return Math.max(0, amount - amountOff - Math.round((amount * percentOff) / 100));
}

/** The price on each day, or null when nobody can say it. */
export async function monthPrices(
  stripe: MonthPriceStripe,
  plan: Pick<PlanInStripe, 'id' | 'customerId' | 'priceId' | 'quantity' | 'currentPeriodEnd'>,
  bill: NextBill,
  days: Date[]
): Promise<(MonthPrice | null)[]> {
  const nothing = days.map(() => null);
  const [price, given, customer] = await Promise.all([
    stripe.getPrice(plan.priceId),
    stripe.getDiscounts(plan.id),
    stripe.getCustomer(plan.customerId),
  ]);
  if (price.isFailure || given.isFailure || !customer.value) {
    console.error('[Billing] The price of a later month could not be read', { id: plan.id });
    return nothing;
  }
  const { unitAmount, currency } = price.value!;
  const discounts = given.value!;
  const isOther = (one: Discount) => one.isOnce || (one.amountOff && one.currency !== currency);
  if (unitAmount === null || currency !== bill.currency || discounts.some(isOther)) return nothing;

  const totalOn = (day: Date) =>
    discounts
      .filter(({ endsAt }) => !endsAt || day < endsAt)
      .reduce(lessDiscount, unitAmount * plan.quantity);
  if (totalOn(plan.currentPeriodEnd) !== bill.total) return nothing;
  const { balance } = customer.value;
  return days.map((day) => {
    const total = totalOn(day);
    const amount = Math.max(0, total + balance);
    return { amount, fromCredit: Math.max(0, total - amount) };
  });
}
