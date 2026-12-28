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
 * A discount counts when the bill is made before its end, to the second: on that second it is gone.
 * What the customer has left with us pays first, and the card pays the rest. A bill that a pause skips
 * does not use that credit. It is read from the customer: a void bill looks as if it had.
 */

import type { Answer } from './one-subscription';
import type { PlanInStripe } from './plan-change-stand';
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

interface Reductions {
  /** In the order in which Stripe takes them off. */
  ofPlan: Discount[];
  /** Counts while the plan has none of its own. */
  ofCustomer: Discount[];
  /** Less than zero: the customer has credit. */
  balance: number;
}

export interface MonthPriceStripe {
  getPrice(priceId: string): Promise<Answer<PriceInStripe>>;
  getReductions(subscriptionId: string): Promise<Answer<Reductions>>;
}

function lessDiscount(amount: number, { percentOff = 0, amountOff = 0 }: Discount): number {
  return Math.max(0, amount - amountOff - Math.round((amount * percentOff) / 100));
}

/** The discounts a bill of that moment has, or null when that is not certain. */
function discountsOn({ ofPlan, ofCustomer }: Reductions, day: Date): Discount[] | null {
  const isOn = ({ endsAt }: Discount) => !endsAt || day < endsAt;
  const plans = ofPlan.filter(isOn);
  if (plans.length > 0) return plans;
  const customers = ofCustomer.filter(isOn);
  // The plan's own has ended by then: whether the customer's takes its place, no preview shows.
  return ofPlan.length > 0 && customers.length > 0 ? null : customers;
}

/** The price on each day, or null when nobody can say it. */
export async function monthPrices(
  stripe: MonthPriceStripe,
  plan: Pick<PlanInStripe, 'id' | 'priceId' | 'quantity' | 'currentPeriodEnd'>,
  bill: NextBill,
  days: Date[]
): Promise<(MonthPrice | null)[]> {
  const nothing = days.map(() => null);
  const [price, given] = await Promise.all([
    stripe.getPrice(plan.priceId),
    stripe.getReductions(plan.id),
  ]);
  if (price.isFailure || given.isFailure) {
    console.error('[Billing] The price of a later month could not be read', { id: plan.id });
    return nothing;
  }
  const { unitAmount, currency } = price.value!;
  const reductions = given.value!;
  const isOther = (one: Discount) => one.isOnce || (one.amountOff && one.currency !== currency);
  const isUnclear = [...reductions.ofPlan, ...reductions.ofCustomer].some(isOther);
  if (unitAmount === null || currency !== bill.currency || isUnclear) return nothing;

  const priceOn = (day: Date): (MonthPrice & { total: number }) | null => {
    const total = discountsOn(reductions, day)?.reduce(lessDiscount, unitAmount * plan.quantity);
    if (total === undefined) return null;
    const amount = Math.max(0, total + reductions.balance);
    return { total, amount, fromCredit: Math.max(0, total - amount) };
  };
  const next = priceOn(plan.currentPeriodEnd);
  const isStripes = next?.total === bill.total && next.amount === bill.amountDue;
  return isStripes ? days.map(priceOn) : nothing;
}
