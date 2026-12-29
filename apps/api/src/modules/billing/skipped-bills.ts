/**
 * The bills a pause should have skipped (#1697). While a payment that ends the pause waits, Stripe
 * makes bills for the plan. When that payment comes to nothing, and nobody puts the pause back before
 * the next bill is taken, the customer has paid for a month that stays paused. That money goes back,
 * and the customer hears of it.
 */

import { sendBillingEmail } from './billing-email';
import { REFUSALS, alarm, failureOf, valueOf, type StripeFailure } from './one-subscription';
import { dateOf } from './pause-dates';
import type { KeepHold } from './plan-change-cards';
import type { PlanChange } from './plan-change-request';
import type { PlanChangeStripe, SkippedBill } from './plan-change-stand';
import { buildGivenBackEmail } from './receipt-email';

type Bills = Pick<
  PlanChangeStripe,
  'listRenewalBills' | 'giveBillBack' | 'voidInvoice' | 'noteOnBill'
>;
interface Work {
  attemptId: string;
  keepHold: KeepHold;
  /**
   * An operator ends this work. Stripe repeats a failure of its own for a day when it is asked with
   * the same key, so it is asked with a new one. That gives nothing back twice: Stripe takes no
   * credit note above what is left of a bill. A failure again leaves the bill to that person.
   */
  byHand?: boolean;
}

const wasPaid = ({ status, total }: SkippedBill) => status === 'paid' && total > 0;
/** Whoever has given a part of it back already was a person. */
const isPaid = (bill: SkippedBill) => wasPaid(bill) && bill.givenBack === 0 && !bill.note;
/** Given back in full, and its customer has not heard of it: an answer was lost, or this process. */
const isUntold = (bill: SkippedBill) => wasPaid(bill) && bill.givenBack >= bill.total && !bill.note;
/** Stripe goes on asking the card for it. */
const isOpen = ({ status }: SkippedBill) => status === 'open' || status === 'uncollectible';

/**
 * Stripe has said no and will not say yes later, as for a payment the customer disputes at their
 * bank. What it lacks only for now is asked for again.
 */
const isFinal = ({ code = '', reason = '' }: StripeFailure) =>
  REFUSALS.has(code) && !FOR_NOW.has(reason);
const FOR_NOW = new Set(['balance_insufficient', 'lock_timeout']);

/**
 * A person settles this bill from here on, and it holds the workspace no longer. Only the note on it
 * says so: without the note the bill stays open, and the next look asks and tells us again.
 */
async function leaveToPerson(
  stripe: Bills,
  invoiceId: string,
  subscriptionId: string,
  why: string
) {
  const what =
    'A paused plan was charged on its old day, and Stripe does not give the money back: settle it by hand';
  alarm(what, { subscriptionId, invoiceId }, new Error(why));
  valueOf(await stripe.noteOnBill(invoiceId, { givenBack: 'refused' }));
}

/**
 * Tells the customer that a bill was given back. Stripe is not asked to: it does not say when its own
 * email about a credit note goes out. The bill says that it was done before the email is sent, so
 * nobody hears of it twice. What goes wrong here holds nothing up: the money is back.
 */
async function tellCustomer(stripe: Bills, bill: SkippedBill, subscriptionId: string) {
  const invoiceId = bill.id;
  alarm('A paused plan was charged on its old day, and the money was given back', {
    subscriptionId,
    invoiceId,
  });
  try {
    await stripe.noteOnBill(invoiceId, { givenBack: 'told' });
    if (!bill.email) throw new Error('The bill names no email address');
    const sent = await sendBillingEmail({
      to: bill.email,
      ...buildGivenBackEmail(bill),
      tags: ['refund', 'billing'],
      metadata: { invoiceId },
    });
    if (sent.isFailure) throw new Error(sent.error?.message);
  } catch (error) {
    const what = 'A customer could not be told that a bill was given back';
    alarm(what, { subscriptionId, invoiceId }, error);
  }
}

/** One bill comes off: made void, or given back. */
async function takeOff(
  stripe: Bills,
  bill: SkippedBill,
  { attemptId, keepHold, byHand }: Work,
  subscriptionId: string
): Promise<void> {
  await keepHold();
  if (isOpen(bill)) {
    valueOf(await stripe.voidInvoice(bill.id));
    // Only what the customer reads on it hangs on this.
    await stripe.noteOnBill(bill.id, { skipped: 'pause' });
    return;
  }
  if (isPaid(bill)) {
    const key = `${attemptId}-${bill.id}`;
    const answer = await stripe.giveBillBack(bill, byHand ? `${key}-${Date.now()}` : key);
    if (answer.isFailure) {
      const failure = failureOf(answer);
      if (!isFinal(failure) && !(byHand && failure.stripeFailed)) throw new Error(failure.message);
      await leaveToPerson(stripe, bill.id, subscriptionId, failure.message);
      return;
    }
  }
  await tellCustomer(stripe, bill, subscriptionId);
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
  let left: SkippedBill[] = [];
  try {
    await work.keepHold();
    const bills = valueOf(await stripe.listRenewalBills(subscriptionId, { from, until }));
    left = bills.filter((bill) => isPaid(bill) || isUntold(bill) || isOpen(bill));
    for (const bill of [...left]) {
      await takeOff(stripe, bill, work, subscriptionId);
      left = left.filter((one) => one !== bill);
    }
    return true;
  } catch (error) {
    const invoiceIds = left
      .filter(isPaid)
      .map(({ id }) => id)
      .join(' ');
    const what = 'A paused plan was charged on its old day, and the money is not back yet';
    alarm(what, { subscriptionId, invoiceIds }, error);
    return false;
  }
}
