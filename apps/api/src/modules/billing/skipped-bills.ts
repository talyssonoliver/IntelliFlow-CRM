/**
 * The bills a pause should have skipped (#1697). While a payment that ends the pause waits, Stripe
 * makes bills for the plan. When that payment comes to nothing, and nobody puts the pause back before
 * the next bill is taken, the customer has paid for a month that stays paused. That money goes back.
 */

import { alarm, failureOf, valueOf } from './one-subscription';
import { dateOf } from './pause-dates';
import type { KeepHold } from './plan-change-cards';
import type { PlanChange } from './plan-change-request';
import type { PlanChangeStripe, SkippedBill } from './plan-change-stand';

type Bills = Pick<PlanChangeStripe, 'listRenewalBills' | 'giveBillBack' | 'voidInvoice'>;
interface Work {
  attemptId: string;
  keepHold: KeepHold;
}

/** Whoever has given something of it back already was a person, or was us. */
const isPaid = ({ status, total, givenBack }: SkippedBill) =>
  status === 'paid' && total > 0 && givenBack === 0;
/** Stripe goes on asking the card for it. */
const isOpen = ({ status }: SkippedBill) => status === 'open' || status === 'uncollectible';

async function takeOff(stripe: Bills, bill: SkippedBill, { attemptId, keepHold }: Work) {
  await keepHold();
  const answer = isPaid(bill)
    ? await stripe.giveBillBack(bill, `${attemptId}-${bill.id}`)
    : await stripe.voidInvoice(bill.id);
  if (answer.isFailure) throw new Error(failureOf(answer).message);
}

/**
 * Takes off every bill of the days between the pause's skipped renewal and its end. A draft is made
 * void by Stripe itself, because the pause is on again. Says whether nothing is left of them.
 */
export async function takeBillsOff(
  stripe: Bills,
  { pause, subscriptionId }: PlanChange,
  work: Work
): Promise<boolean> {
  if (pause?.kind !== 'resume') return true;
  const [from, until] = [dateOf(pause.renewsAt), dateOf(pause.until)];
  if (from > new Date() || from >= until) return true;
  let paid: SkippedBill[] = [];
  try {
    await work.keepHold();
    const bills = valueOf(await stripe.listRenewalBills(subscriptionId, { from, until }));
    paid = bills.filter(isPaid);
    for (const bill of bills.filter((one) => isPaid(one) || isOpen(one))) {
      await takeOff(stripe, bill, work);
    }
  } catch (error) {
    const invoiceIds = paid.map(({ id }) => id).join(' ');
    const what = 'A paused plan was charged on its old day, and the money is not back yet';
    alarm(what, { subscriptionId, invoiceIds }, error);
    return false;
  }
  for (const { id: invoiceId } of paid) {
    const what = 'A paused plan was charged on its old day, and the money was given back';
    alarm(what, { subscriptionId, invoiceId });
  }
  return true;
}
