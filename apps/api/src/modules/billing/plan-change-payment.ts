/**
 * Paying for a plan change, and ending it (#1697): on when it is paid, and otherwise the plan as it was
 * before. How the parts of a change work together is told in plan-change.ts.
 */

import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import {
  CHECKOUT_RUNNING_MESSAGE,
  PLANNED_CHANGE_LOST_MESSAGE,
  PLAN_CARD_NOT_BACK_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  RESUME_CARD_REFUSED_MESSAGE,
} from '@intelliflow/validators';
import { dbTime, freeSince } from './db-clock';
import {
  BILL_TOO_HIGH,
  IN_FLIGHT_MS,
  alarm,
  askUntilClear,
  change as writeDown,
  hold,
  isWithin,
  leaveOpen,
  leaveUnclear,
  pause,
  refuseUnclear,
  settle,
  valueOf,
  type Db,
  type Held,
} from './one-subscription';
import {
  hasEnded,
  takeCardsBack,
  tellOnce,
  type CardsLeft,
  type KeepHold,
  type OwnCard,
} from './plan-change-cards';
import { lookAgainSoon } from './look-again';
import { requestOf, type PlanChange } from './plan-change-request';
import { keepPauseOff, putPauseBack } from './pause-switch';
import { takeBillsOff } from './skipped-bills';
import {
  type PlanInStripe,
  type PlanChangeStripe,
  type Refused,
  type Ended,
  type Stand,
  samePlanned,
  sameTarget,
  standOf,
  readPlan,
  readSettled,
} from './plan-change-stand';

// ─── Ending a change ─────────────────────────────────────────────────────────

const CLOSED_BLIND =
  'A plan change was closed without a result, as the plan is another one or nobody can tell: nothing was put back';

const OTHER_PLANNED = 'A planned plan change was not put back, as another one is planned now';

/**
 * Puts a change planned for the end of the period back, with the card the plan had before: the plan
 * may still name the other one. Says whether it is there.
 */
export async function restorePlanned(
  stripe: PlanChangeStripe,
  change: PlanChange,
  { attemptId, keepHold }: { attemptId: string; keepHold: KeepHold }
): Promise<boolean> {
  const { planned, cards, subscriptionId } = change;
  if (!planned) return true;
  const read = async () => {
    await keepHold();
    const now = await readPlan(stripe, subscriptionId);
    // A plan that ends is not changed after its end.
    const isEnding = now.cancelAtPeriodEnd || hasEnded(now);
    const back = isEnding || samePlanned(now.plannedChange, planned);
    return { now, back };
  };
  try {
    const { now, back } = await read();
    if (back) return true;
    if (change.from && !sameTarget(now, change.from)) {
      // It was planned for another plan than the one there is now.
      tellOnce(change, CLOSED_BLIND, { attemptId });
      return true;
    }
    if (now.plannedChange) {
      // Somebody has planned another one since: that is the later word.
      tellOnce(change, OTHER_PLANNED, { attemptId });
      return true;
    }
    const stillPays = cards && now.defaultPaymentMethodId === cards.paying;
    const card = stillPays ? cards.ofPlan : now.defaultPaymentMethodId;
    // Without one named here, Stripe would copy the other card from the plan.
    if (stillPays && !card) throw new Error('The plan does not have its own card back');
    const plan = { ...now, defaultPaymentMethodId: card ?? undefined };
    await keepHold();
    // A new key each time: Stripe would repeat an earlier no. It takes one schedule for a plan.
    await stripe.schedulePlanChange(plan, planned, `${attemptId}-back-${randomUUID()}`);
    if ((await read()).back) return true;
    throw new Error('Stripe did not take the planned change back');
  } catch (error) {
    alarm('A planned plan change was removed and could not be put back', { subscriptionId }, error);
    return false;
  }
}

/**
 * The plan as it was before the change: its pause and the bills that skips, its cards, and what was
 * planned unless the change is on.
 */
export async function putBack(
  stripe: PlanChangeStripe,
  change: PlanChange,
  work: { attemptId: string; keepHold: KeepHold; wasMade?: boolean; byHand?: boolean }
): Promise<CardsLeft & { plannedLost: boolean; pauseLeft: boolean }> {
  if (change.elsewhere) {
    const left = await takeCardsBack(stripe, change, work.keepHold);
    return { ...left, plannedLost: false, pauseLeft: false };
  }
  const setPause = work.wasMade ? keepPauseOff : putPauseBack;
  const isPauseSet = await setPause(stripe, change, work.keepHold);
  const areBillsOff = work.wasMade || (await takeBillsOff(stripe, change, work));
  const pauseLeft = !isPauseSet || !areBillsOff;
  const left = await takeCardsBack(stripe, change, work.keepHold);
  const plannedLost = !work.wasMade && !(await restorePlanned(stripe, change, work));
  return { ...left, plannedLost, pauseLeft };
}

/**
 * Nothing was charged and the plan is the old one. The lock is kept until the rest is as it was: when
 * a card cannot be taken back, the row stays open, and the next event or plan action tries again.
 */
export async function endRefused(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<Refused> {
  const keepHold = () => hold(db, held);
  const work = { attemptId: held.id, keepHold, byHand: held.byHand };
  const { plannedLost, ...left } = await putBack(stripe, change, work);
  const byBank = change.refused;
  const { removalAsked, cardAsked, elsewhere } = change;
  const mayArrive = (askedAt?: number) =>
    askedAt !== undefined && isWithin(IN_FLIGHT_MS, new Date(askedAt));
  const mayBeRemoved = mayArrive(removalAsked);
  const isOpen = mayBeRemoved || mayArrive(cardAsked);
  if (left.cardStays || left.typedStays || left.pauseLeft || isOpen) {
    const planned = plannedLost || mayBeRemoved ? change.planned : undefined;
    const request = requestOf({ ...change, planned, over: true });
    await writeDown(db, held, { request, workedOnUntil: freeSince(), stripeFailedAt: null });
    lookAgainSoon();
    return { status: 'refused', plannedLost, byBank, elsewhere, isOpen, ...left };
  }
  await writeDown(db, held, {
    state: 'FAILED',
    settledAt: dbTime(),
    workedOnUntil: freeSince(),
    request: requestOf(change),
  });
  return { status: 'refused', plannedLost, byBank, elsewhere };
}

/**
 * The plan is neither as it was nor as it was asked for, or nobody can say after a day. What somebody
 * else has done with it stays, and a person looks at it.
 */
export function endElsewhere(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<Refused> {
  const ended = { ...change, elsewhere: true, planned: undefined };
  const { invoiceId } = change;
  tellOnce(ended, CLOSED_BLIND, { tenantId: held.tenantId, attemptId: held.id, invoiceId });
  return endRefused(db, stripe, held, ended);
}

/** The newest bill is of this change, which Stripe has dropped: the plan is the one before it. */
const isDropped = (plan: PlanInStripe, { from }: PlanChange): boolean =>
  !plan.hasPendingUpdate &&
  plan.latestInvoice?.billingReason === 'subscription_update' &&
  !!from &&
  sameTarget(plan, from);

/** The change with its bill, from the first time that is seen: a later one is not ours. */
export async function noteBill(
  db: Db,
  held: Held,
  change: PlanChange,
  { plan, stand }: { plan: PlanInStripe; stand: Stand }
): Promise<PlanChange> {
  const newest = plan.latestInvoice?.id;
  const { billBefore } = change;
  // Without the bill before it, as in a row of an earlier version, nobody can say whose it is.
  if (!newest || change.invoiceId || billBefore === undefined || newest === billBefore)
    return change;
  if (stand === 'gone' && !isDropped(plan, change)) return change;
  if (plan.latestInvoice?.billingReason === 'subscription_cycle') return change;
  const noted = { ...change, invoiceId: newest };
  // One that is paid is settled in a moment.
  if (stand !== 'changed') await writeDown(db, held, { request: requestOf(noted) });
  return noted;
}

/**
 * The customer ended the plan before this payment had a result, and has paid now for a plan that
 * ends. A person looks at the money. Told once: the word is taken out of the row before the rest.
 */
async function tellPaidAfterEnd(
  db: Db,
  held: Held,
  change: PlanChange,
  { latestInvoice }: PlanInStripe
): Promise<void> {
  const { tenantId } = held;
  alarm('A plan change was paid after its plan was set to end', {
    tenantId,
    invoiceId: latestInvoice?.id,
  });
  await writeDown(db, held, { request: requestOf(change) }).catch(() => false);
}

const NOT_COMPARED = 'Nobody could compare the bill of a plan change with what was confirmed';

/** The bill of this change. A renewal may have made a newer one since. */
async function ownBill(
  stripe: PlanChangeStripe,
  { invoiceId, pause, billBefore }: PlanChange,
  { latestInvoice: newest }: PlanInStripe
): Promise<{ id: string; total?: number } | null | undefined> {
  if (invoiceId && newest?.id !== invoiceId) return valueOf(await stripe.getInvoice(invoiceId));
  const before = pause?.kind === 'resume' ? pause.billBefore : billBefore;
  if (!newest || invoiceId) return newest;
  if (before === undefined || newest.id === before) return undefined;
  if (newest.billingReason === 'subscription_cycle') throw new Error('Its bill is not the newest');
  return newest;
}

/**
 * What was taken against what the customer confirmed, both before credit: the credit of a payer goes to
 * whichever of their bills comes first, and changes nothing of what they pay in all. When it is more, a
 * person gives the difference back.
 */
async function compareBill(
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange,
  plan: PlanInStripe
): Promise<void> {
  const { confirmedTotal: confirmed, invoiceId } = change;
  if (confirmed === undefined) return;
  const { tenantId, id: attemptId } = held;
  const bill = await ownBill(stripe, change, plan).catch((error: unknown) => {
    // The customer has paid: that they have the plan does not wait for this.
    tellOnce(change, NOT_COMPARED, { tenantId, attemptId, invoiceId }, error);
    return undefined;
  });
  if (bill?.total === undefined || bill.total <= confirmed) return;
  const amounts = { confirmed: String(confirmed), charged: String(bill.total) };
  tellOnce(change, BILL_TOO_HIGH, { tenantId, attemptId, invoiceId: bill.id, ...amounts });
}
export async function endChanged(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  paid: PlanChange,
  plan: PlanInStripe
): Promise<Ended> {
  const change = { ...paid, endedMeanwhile: undefined };
  await compareBill(stripe, held, change, plan);
  if (paid.endedMeanwhile) await tellPaidAfterEnd(db, held, change, plan);
  // The customer has paid and has the plan: whatever goes wrong from here on is not theirs to hear.
  const left = await takeCardsBack(stripe, change, () => hold(db, held)).catch(
    (): CardsLeft => ({ cardStays: true, typedStays: !!change.cards?.typed })
  );
  const isPauseOff = await keepPauseOff(stripe, change, () => hold(db, held));
  const isDone = !left.cardStays && !left.typedStays && isPauseOff;
  // Otherwise it stays open. The webhook, or the next change, finds the new plan and ends it.
  if (!isDone) lookAgainSoon();
  const stayOpen = async () => {
    await writeDown(db, held, { request: requestOf(change) });
    await leaveOpen(db, held);
  };
  await (isDone ? settle(db, held, plan.id) : stayOpen()).catch((error: unknown) => {
    console.error('[Billing] A plan change could not be settled', { id: held.id, error });
  });
  if (!change.cards) return { status: 'changed', plan };
  // The customer has the plan, whether or not it can be read once more.
  const now = await readPlan(stripe, plan.id).catch(() => plan);
  return { status: 'changed', plan: now, ...left };
}

const PAUSE_LEFT_MESSAGE = 'We are still putting your pause back, before your next bill.';
export const PAUSE_NOT_CLOSED_MESSAGE =
  'We are still putting your pause back, so nothing was changed or charged now. Try again in a moment.';

export function refusal({ plannedLost, cardStays, pauseLeft }: Refused, why: string): never {
  const message = [
    why,
    pauseLeft && PAUSE_LEFT_MESSAGE,
    cardStays && PLAN_CARD_NOT_BACK_MESSAGE,
    plannedLost && PLANNED_CHANGE_LOST_MESSAGE,
  ];
  throw new TRPCError({ code: 'BAD_REQUEST', message: message.filter(Boolean).join(' ') });
}

/** Leaves it open: nobody knows yet whether it was paid, so nothing else may be charged. */
export async function endUnclear(db: Db, held: Held): Promise<never> {
  await leaveUnclear(db, held);
  return refuseUnclear(held);
}

/** Somebody could still pay these. */
const UNPAID = new Set(['open', 'uncollectible']);

/**
 * What became of the bill of a change that the plan does not show, or undefined when we have seen
 * none. One that is still open would let somebody pay for nothing, so it is made void.
 */
export async function billOf(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  { invoiceId }: PlanChange,
  { latestInvoice }: PlanInStripe
): Promise<'paid' | 'void' | undefined> {
  if (!invoiceId) return undefined;
  const read = async () => valueOf(await stripe.getInvoice(invoiceId))?.status ?? 'void';
  let status = latestInvoice?.id === invoiceId ? latestInvoice.status : await read();
  if (status && UNPAID.has(status)) {
    await hold(db, held);
    await stripe.voidInvoice(invoiceId);
    status = await read();
  }
  if (status === 'paid' || status === 'void') return status;
  throw new Error('The bill of a plan change is neither paid nor void');
}

export const NOT_SOLD = 'A plan change was paid, and the plan is not the one that was sold';

/** Its bill is paid, and the plan is another one than was sold. A person looks at the money. */
export async function endPaidOther(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<Ended> {
  // The plan may show it a moment after the payment.
  if (isWithin(IN_FLIGHT_MS, held.askedAt)) return endUnclear(db, held);
  const { tenantId } = held;
  const { invoiceId } = change;
  tellOnce(change, NOT_SOLD, { tenantId, invoiceId });
  const plan = await readPlan(stripe, change.subscriptionId);
  // Also for the page that asks after this row is closed.
  await writeDown(db, held, { request: requestOf(change) });
  const ended = await endChanged(db, stripe, held, change, plan);
  return ended.status === 'changed' ? { ...ended, isOther: true } : ended;
}

/**
 * Takes an unpaid change back by making its invoice void, so that nobody can pay it later. A payment
 * may arrive at that very moment, so the plan is read just before and just after: paid in between,
 * the customer keeps the payment and the new plan.
 */
export async function takeBack(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<Ended> {
  let { plan, stand } = await readSettled(db, stripe, held, change);
  // Written down with the end: only after a refusal may another card go first.
  const refused = change.refused || stand === 'refused' || undefined;
  if ((stand === 'refused' || stand === 'approval') && plan.latestInvoice) {
    await hold(db, held);
    // Its answer says nothing certain: the invoice may have been paid a moment ago.
    await stripe.voidInvoice(plan.latestInvoice.id);
    ({ plan, stand } = await readSettled(db, stripe, held, change));
  }
  if (stand === 'changed') return endChanged(db, stripe, held, change, plan);
  if (stand !== 'gone') return endUnclear(db, held);
  // Stripe may have dropped the change a moment ago, and its bill can still be open or be paid.
  const bill = await billOf(db, stripe, held, change, plan);
  if (bill === 'paid') return endPaidOther(db, stripe, held, change);
  return endRefused(db, stripe, held, { ...change, refused });
}

// ─── Paying for a change ─────────────────────────────────────────────────────

/** Stripe has said where the change stands, so it is no longer held as one without a result. */
async function noteAnswer(db: Db, held: Held): Promise<void> {
  held.unclear = false;
  held.told = false;
  held.stripeFailedAt = null;
  await writeDown(db, held, { stripeFailedAt: null });
}

const lost = (): Promise<never> => Promise.reject(running());
export const running = () => new TRPCError({ code: 'CONFLICT', message: CHECKOUT_RUNNING_MESSAGE });

export const refusedMessageOf = ({ pause: work }: PlanChange): string =>
  work ? RESUME_CARD_REFUSED_MESSAGE : PLAN_CHANGE_CARD_REFUSED_MESSAGE;

const sendCharge = (stripe: PlanChangeStripe, change: PlanChange, idempotencyKey: string) =>
  change.pause
    ? stripe.startNewPeriod(change.subscriptionId, { resumeId: change.pause.id }, idempotencyKey)
    : stripe.chargePlanChange(change.subscriptionId, change, idempotencyKey);

/** Asks for the change, which charges the plan's own card. Says no only when nothing was made. */
export async function charge(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<void> {
  await askUntilClear<PlanInStripe>(db, held, {
    send: () => sendCharge(stripe, change, held.id),
    answered: async (plan) => plan,
    refused: async ({ code, message }) => {
      // Stripe may have kept the change all the same, waiting for a payment: then that is followed.
      const plan = await readPlan(stripe, change.subscriptionId);
      if (standOf(plan, change) !== 'gone') return plan;
      const byBank = code === 'STRIPE_CARD_ERROR';
      const refused = change.refused || byBank || undefined;
      const ended = await endRefused(db, stripe, held, { ...change, refused });
      return refusal(ended, byBank ? refusedMessageOf(change) : message);
    },
    lookFor: async () => {
      const plan = await readPlan(stripe, change.subscriptionId);
      return standOf(plan, change) === 'gone' ? undefined : plan;
    },
    lost,
  });
  await noteAnswer(db, held);
}

/** Pays the invoice of the change with another card. What came of it is read afterwards. */
async function payWith(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange,
  { invoiceId, card }: { invoiceId: string; card: string }
): Promise<void> {
  const read = () => readPlan(stripe, change.subscriptionId);
  await askUntilClear<unknown>(db, held, {
    send: () => stripe.payInvoiceWithCard(invoiceId, card, `${held.id}-backup`),
    answered: async (value) => value,
    // Also what Stripe says when the bank has to approve this card, or the invoice is paid already.
    refused: async () => read(),
    lookFor: async () => {
      const plan = await read();
      // An invoice that looks unpaid proves nothing while this card's payment may be on its way.
      return standOf(plan, change) === 'refused' ? undefined : plan;
    },
    lost,
  });
  await noteAnswer(db, held);
}

/** Follows the change to its end, or to the customer's bank. */
export async function conclude(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  asked: PlanChange,
  backup?: OwnCard
): Promise<Ended> {
  let { plan, stand } = await readSettled(db, stripe, held, asked);
  const change = await noteBill(db, held, asked, { plan, stand });
  if (stand === 'refused' && plan.latestInvoice) {
    await hold(db, held);
    const card = await backup?.(plan);
    if (card) {
      const invoiceId = plan.latestInvoice.id;
      await payWith(db, stripe, held, change, { invoiceId, card });
      ({ plan, stand } = await readSettled(db, stripe, held, change));
    }
  }
  if (stand === 'changed') return endChanged(db, stripe, held, change, plan);
  if (stand === 'approval') return waitForBank(db, held, plan);
  if (stand === 'settling') return endUnclear(db, held);
  return takeBack(db, stripe, held, change);
}

/** The row stays open while the customer is at the bank, and nobody works on it. */
export async function waitForBank(db: Db, held: Held, plan: PlanInStripe): Promise<Ended> {
  const clientSecret = plan.latestInvoicePaymentIntentClientSecret;
  if (!clientSecret) return endUnclear(db, held);
  await leaveOpen(db, held);
  return { status: 'needs_approval', changeId: held.id, clientSecret };
}
