/**
 * Changing the plan a workspace has (#1697).
 *
 * A change that costs money happens now, and only when it is paid. Stripe keeps the old plan until
 * then (a pending update), so the invoice of the change is the one thing to follow: paid, the new
 * plan is on; void, nothing happened. The plan's own card is charged first. Another card is tried
 * only after a definite refusal, on the same invoice, so that two cards can never both pay. After
 * their bank said no, the customer may choose to pay with that other card alone: it is on the plan
 * while the change is made, and the plan's own card is put back when it ends.
 *
 * A change that costs less is planned for the end of the paid period.
 *
 * Every change is written down before Stripe is asked, as a checkout is: its id is the idempotency
 * key, and the open row is the workspace's lock. Two clicks, or two tabs, make one change.
 *
 * What Stripe says of the subscription decides, never the answer to one request: it is read again
 * before and after anything that takes a change back.
 */

import { TRPCError } from '@trpc/server';
import {
  CHECKOUT_RUNNING_MESSAGE,
  ENDING_BLOCKS_PLAN_CHANGE_MESSAGE,
  PLANNED_CHANGE_LOST_MESSAGE,
  PLANNED_CHANGE_STAYS_MESSAGE,
  PLAN_ALREADY_PLANNED_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
  PLAN_CARD_NOT_BACK_MESSAGE,
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
} from '@intelliflow/validators';
import {
  HELD_AFTER_FAILURE_MS,
  IN_FLIGHT_MS,
  REFUSALS,
  SETTLING,
  alarm,
  askUntilClear,
  change as writeDown,
  fail,
  failureOf,
  heldFrom,
  hold,
  isWithin,
  leaveOpen,
  leaveUnclear,
  mayHaveCharged,
  namesOf,
  open,
  pause,
  refuse,
  refuseUnclear,
  settle,
  valueOf,
  type Answer,
  type CheckoutStripe,
  type Db,
  type FoundSubscription,
  type Held,
  type OpenAttempt,
} from './one-subscription';
import { planChangeIn, requestOf, type PlanChange, type Target } from './plan-change-request';

export interface PlanInStripe extends FoundSubscription {
  customerId: string;
  quantity: number;
  itemId?: string;
  cancelAtPeriodEnd: boolean;
  hasPendingUpdate?: boolean;
  scheduleId?: string;
  plannedChange?: Target & { at: Date };
}

export interface PlanChangeStripe extends Pick<CheckoutStripe, 'voidInvoice'> {
  getSubscription(subscriptionId: string): Promise<Answer<PlanInStripe | null>>;
  chargePlanChange(
    subscriptionId: string,
    change: PlanChange,
    idempotencyKey: string
  ): Promise<Answer<PlanInStripe>>;
  payInvoiceWithCard(
    invoiceId: string,
    paymentMethodId: string,
    idempotencyKey: string
  ): Promise<Answer<unknown>>;
  schedulePlanChange(
    plan: { id: string; scheduleId?: string; defaultPaymentMethodId?: string },
    target: Target,
    idempotencyKey?: string
  ): Promise<Answer<unknown>>;
  updateSubscription(
    subscriptionId: string,
    params: { defaultPaymentMethodId: string | null }
  ): Promise<Answer<unknown>>;
  releaseSchedule(scheduleId: string): Promise<Answer<unknown>>;
}

export type ChangeOutcome =
  | { status: 'changed'; plan: PlanInStripe }
  | { status: 'planned'; plan: PlanInStripe }
  /** The customer's bank has to approve the payment: the browser asks for it with this secret. */
  | { status: 'needs_approval'; changeId: string; clientSecret: string };

/** How a change ended or where it waits. `refused` becomes an error that says why. */
interface Refused {
  status: 'refused';
  plannedLost: boolean;
  /** The other card may still be on the plan. */
  cardStays?: boolean;
}
type Ended = Exclude<ChangeOutcome, { status: 'planned' }> | Refused;

export interface PlanOrder {
  userId: string;
  tenantId: string;
  /** The plan as the change was worked out for it. It is read again once nobody else can change it. */
  plan: PlanInStripe;
}

export interface Order extends PlanOrder {
  target: Target;
  /** Refuses when Stripe would charge another price than the customer was shown. */
  checkPrice: (plan: PlanInStripe) => Promise<void>;
}

/** A card that is not the plan's own, ready to be charged, or undefined. */
export type OtherCard = (plan: PlanInStripe) => Promise<string | undefined>;

const sameTarget = (a: Target, b: Target) => a.priceId === b.priceId && a.quantity === b.quantity;
const targetOf = ({ priceId, quantity }: Target): Target => ({ priceId, quantity });
/** The same change at the same amount. What was planned before says nothing about that. */
const sameChange = (a: PlanChange, b: PlanChange) =>
  sameTarget(a, b) &&
  a.subscriptionId === b.subscriptionId &&
  a.prorationDate === b.prorationDate &&
  a.otherCard === b.otherCard;

// ─── What Stripe says of a change ────────────────────────────────────────────

/** `gone`: the subscription has the old plan, and nothing waits to change it. */
type Stand = 'changed' | 'approval' | 'settling' | 'refused' | 'gone';

function standOf(plan: PlanInStripe, change: Target): Stand {
  if (sameTarget(plan, change)) return 'changed';
  const { status: invoice, paymentStatus: payment = '' } = plan.latestInvoice ?? {};
  if (!plan.hasPendingUpdate || invoice === 'void') return 'gone';
  if (invoice === 'paid' || SETTLING.has(payment)) return 'settling';
  if (payment === 'requires_action') return 'approval';
  return payment === 'requires_payment_method' ? 'refused' : 'settling';
}

/** A paid change reaches the subscription a moment after its payment. */
const SETTLE_WAITS_MS = [0, 500, 1_000, 2_000, 3_000];

async function readPlan(stripe: PlanChangeStripe, id: string): Promise<PlanInStripe> {
  const plan = valueOf(await stripe.getSubscription(id));
  if (!plan) throw new TRPCError({ code: 'NOT_FOUND', message: 'No active subscription found.' });
  return plan;
}

interface Read {
  plan: PlanInStripe;
  stand: Stand;
}

async function readSettled(stripe: PlanChangeStripe, change: PlanChange): Promise<Read> {
  let read: Read | undefined;
  for (const wait of SETTLE_WAITS_MS) {
    if (wait) await pause(wait);
    const plan = await readPlan(stripe, change.subscriptionId);
    read = { plan, stand: standOf(plan, change) };
    if (read.stand !== 'settling') break;
  }
  return read!;
}

// ─── Ending a change ─────────────────────────────────────────────────────────

/**
 * Takes the card that paid for this change off the plan, which renews from its own. A card the
 * customer has put on the plan meanwhile stays. Says whether the plan is as it should be.
 */
async function restoreCard(stripe: PlanChangeStripe, change: PlanChange): Promise<boolean> {
  const { cards, subscriptionId } = change;
  if (!cards) return true;
  const isOff = async () =>
    (await readPlan(stripe, subscriptionId)).defaultPaymentMethodId !== cards.paying;
  try {
    if (await isOff()) return true;
    await stripe.updateSubscription(subscriptionId, { defaultPaymentMethodId: cards.ofPlan });
    if (await isOff()) return true;
    throw new Error('Stripe did not take the card of the plan back');
  } catch (error) {
    alarm(
      'The card of a plan could not be put back after a plan change',
      { subscriptionId },
      error
    );
    return false;
  }
}

/** Puts a change planned for the end of the period back. Says whether it is there. */
async function restorePlanned(
  stripe: PlanChangeStripe,
  change: PlanChange,
  attemptId: string
): Promise<boolean> {
  const { planned, subscriptionId } = change;
  if (!planned) return true;
  const isBack = async () => {
    const now = await readPlan(stripe, subscriptionId);
    return { now, back: !!now.plannedChange && sameTarget(now.plannedChange, planned) };
  };
  try {
    const { now, back } = await isBack();
    if (back) return true;
    await stripe.schedulePlanChange(now, planned, `${attemptId}-back`);
    if ((await isBack()).back) return true;
    throw new Error('Stripe did not take the planned change back');
  } catch (error) {
    alarm('A planned plan change was removed and could not be put back', { subscriptionId }, error);
    return false;
  }
}

/** Nothing was charged and the plan is the old one. The lock is kept until the rest is as it was. */
async function endRefused(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<Refused> {
  const { plannedLost, cardStays } = await putBack(stripe, change, held.id);
  await fail(db, held);
  return { status: 'refused', plannedLost, cardStays };
}

/** The plan as it was before the change: its card first, which a planned change names, too. */
export async function putBack(
  stripe: PlanChangeStripe,
  change: PlanChange,
  attemptId: string,
  wasMade = false
): Promise<{ cardStays: boolean; plannedLost: boolean }> {
  const cardStays = !(await restoreCard(stripe, change));
  const plannedLost = !wasMade && !(await restorePlanned(stripe, change, attemptId));
  return { cardStays, plannedLost };
}

async function endChanged(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange,
  plan: PlanInStripe
): Promise<Ended> {
  const isDone = await restoreCard(stripe, change);
  // Otherwise it stays open. The webhook, or the next change, finds the new plan and ends it.
  await (isDone ? settle(db, held, plan.id) : leaveOpen(db, held)).catch((error: unknown) => {
    console.error('[Billing] A plan change could not be settled', { id: held.id, error });
  });
  if (!change.cards) return { status: 'changed', plan };
  // The customer has the plan, whether or not it can be read once more.
  const now = await readPlan(stripe, plan.id).catch(() => plan);
  return { status: 'changed', plan: now };
}

function refusal({ plannedLost, cardStays }: Refused, why: string): never {
  const message = [
    why,
    cardStays && PLAN_CARD_NOT_BACK_MESSAGE,
    plannedLost && PLANNED_CHANGE_LOST_MESSAGE,
  ];
  throw new TRPCError({ code: 'BAD_REQUEST', message: message.filter(Boolean).join(' ') });
}

/** Leaves it open: nobody knows yet whether it was paid, so nothing else may be charged. */
async function endUnclear(db: Db, held: Held): Promise<never> {
  await leaveUnclear(db, held);
  return refuseUnclear(held);
}

/**
 * Takes an unpaid change back by making its invoice void, so that nobody can pay it later. A payment
 * may arrive at that very moment, so the plan is read just before and just after: paid in between,
 * the customer keeps the payment and the new plan.
 */
async function takeBack(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<Ended> {
  await hold(db, held);
  let { plan, stand } = await readSettled(stripe, change);
  if ((stand === 'refused' || stand === 'approval') && plan.latestInvoice) {
    // Its answer says nothing certain: the invoice may have been paid a moment ago.
    await stripe.voidInvoice(plan.latestInvoice.id);
    ({ plan, stand } = await readSettled(stripe, change));
  }
  if (stand === 'changed') return endChanged(db, stripe, held, change, plan);
  if (stand === 'gone') return endRefused(db, stripe, held, change);
  return endUnclear(db, held);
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
const running = () => new TRPCError({ code: 'CONFLICT', message: CHECKOUT_RUNNING_MESSAGE });

/** Asks for the change, which charges the plan's own card. Says no only when nothing was made. */
async function charge(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<void> {
  await askUntilClear<PlanInStripe>(db, held, {
    send: () => stripe.chargePlanChange(change.subscriptionId, change, held.id),
    answered: async (plan) => plan,
    refused: async ({ code, message }) => {
      // Stripe may have kept the change all the same, waiting for a payment: then that is followed.
      const plan = await readPlan(stripe, change.subscriptionId);
      if (standOf(plan, change) !== 'gone') return plan;
      const ended = await endRefused(db, stripe, held, change);
      return refusal(
        ended,
        code === 'STRIPE_CARD_ERROR' ? PLAN_CHANGE_CARD_REFUSED_MESSAGE : message
      );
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
async function conclude(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange,
  backup?: OtherCard
): Promise<Ended> {
  let { plan, stand } = await readSettled(stripe, change);
  if (stand === 'refused' && plan.latestInvoice) {
    await hold(db, held);
    const card = await backup?.(plan);
    if (card) {
      const invoiceId = plan.latestInvoice.id;
      await payWith(db, stripe, held, change, { invoiceId, card });
      await hold(db, held);
      ({ plan, stand } = await readSettled(stripe, change));
    }
  }
  if (stand === 'changed') return endChanged(db, stripe, held, change, plan);
  if (stand === 'approval') return waitForBank(db, held, plan);
  if (stand === 'settling') return endUnclear(db, held);
  return takeBack(db, stripe, held, change);
}

/** The row stays open while the customer is at the bank, and nobody works on it. */
async function waitForBank(db: Db, held: Held, plan: PlanInStripe): Promise<Ended> {
  const clientSecret = plan.latestInvoicePaymentIntentClientSecret;
  if (!clientSecret) return endUnclear(db, held);
  await leaveOpen(db, held);
  return { status: 'needs_approval', changeId: held.id, clientSecret };
}

// ─── A change someone left open ──────────────────────────────────────────────

interface Resumed {
  /** What the customer asks for now, when it may be the same change. */
  wanted?: PlanChange;
  backup?: OtherCard;
  /** The customer gave the bank's approval up, or asks for something else. */
  gaveUp?: boolean;
}

/** Goes on with an open change from what Stripe says of it. Nobody else works on it meanwhile. */
async function resume(
  db: Db,
  stripe: PlanChangeStripe,
  row: OpenAttempt,
  change: PlanChange,
  { wanted, backup, gaveUp }: Resumed
): Promise<Ended> {
  if (row.workedOnUntil > new Date()) throw running();
  const held = heldFrom(row);
  await hold(db, held);
  // Stripe was never asked: nothing can have been charged.
  if (!row.askedAt) return endRefused(db, stripe, held, change);
  try {
    const { plan, stand } = await readSettled(stripe, change);
    const isWanted = !!wanted && sameChange(wanted, change);
    if (stand === 'changed') return await endChanged(db, stripe, held, change, plan);
    if (stand === 'settling') return await endUnclear(db, held);
    if (stand === 'approval' && !gaveUp && (!wanted || isWanted)) {
      return await waitForBank(db, held, plan);
    }
    if (stand !== 'gone') return await takeBack(db, stripe, held, change);
    // Stripe shows no trace of it. The request may still be on its way, or be finished later.
    if (isWithin(IN_FLIGHT_MS, row.askedAt)) {
      if (!isWanted) return await endUnclear(db, held);
      await charge(db, stripe, held, change);
      return await conclude(db, stripe, held, change, backup);
    }
    if (isWithin(HELD_AFTER_FAILURE_MS, row.stripeFailedAt)) return await endUnclear(db, held);
    return await endRefused(db, stripe, held, change);
  } catch (error) {
    await leaveOpen(db, held);
    throw error;
  }
}

const openRow = (db: Db, tenantId: string) =>
  db.billingCheckoutAttempt.findFirst({ where: { tenantId, state: 'ASKING' } });

/**
 * Before a new change: ends the one that is open. Returns its result when it is the very change the
 * customer asks for, as after a second click.
 */
async function clearTheWay(
  db: Db,
  stripe: PlanChangeStripe,
  { tenantId, plan }: PlanOrder,
  resumed: Resumed = {}
): Promise<ChangeOutcome | undefined> {
  const row = await openRow(db, tenantId);
  if (!row) return undefined;
  const change = planChangeIn(row.request);
  if (!change) {
    // A checkout. The plan in use may be what it bought, before anything here could say so.
    if (plan.metadata?.attemptId !== row.id) refuse(CHECKOUT_RUNNING_MESSAGE);
    await db.billingCheckoutAttempt.updateMany({
      where: { id: row.id, tenantId, state: 'ASKING' },
      data: { state: 'SETTLED', stripeSubscriptionId: plan.id, settledAt: new Date() },
    });
    return undefined;
  }
  const { wanted } = resumed;
  const work = () => resume(db, stripe, row, change, { gaveUp: !wanted, ...resumed });
  const ended = await mayHaveCharged(namesOf(heldFrom(row)), work);
  if (ended.status === 'refused') return undefined;
  // The page knew of it already, and asks for something else now.
  if (ended.status === 'changed' && sameTarget(plan, change)) return undefined;
  if (ended.status === 'changed' && !(wanted && sameTarget(wanted, change))) {
    refuse(PLAN_CHANGED_MEANWHILE_MESSAGE);
  }
  return ended;
}

// ─── New changes ─────────────────────────────────────────────────────────────

/** The plan as it is now that nobody else can change it, refused when it is not the one shown. */
async function planToChange(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  shown: PlanInStripe
): Promise<PlanInStripe> {
  let now = await readPlan(stripe, shown.id);
  if (now.hasPendingUpdate && now.latestInvoice) {
    // No open row knows of this one, so its customer was told it is over.
    await hold(db, held);
    await stripe.voidInvoice(now.latestInvoice.id);
    now = await readPlan(stripe, shown.id);
    if (now.hasPendingUpdate && now.latestInvoice?.status !== 'void') {
      refuse(CHECKOUT_RUNNING_MESSAGE);
    }
  }
  if (!sameTarget(now, shown) || now.status !== shown.status) {
    refuse(PLAN_CHANGED_MEANWHILE_MESSAGE);
  }
  return now;
}

/** Removes what was planned for the end of the period, and makes sure that it is gone. */
async function removePlanned(stripe: PlanChangeStripe, plan: PlanInStripe): Promise<PlanInStripe> {
  if (!plan.scheduleId) return plan;
  const released = await stripe.releaseSchedule(plan.scheduleId);
  const now = await readPlan(stripe, plan.id);
  if (!now.scheduleId) return now;
  console.error('[Billing] A planned plan change could not be removed', {
    id: plan.id,
    error: failureOf(released),
  });
  throw new TRPCError({ code: 'CONFLICT', message: PLANNED_CHANGE_STAYS_MESSAGE });
}

const refuseEnding = ({ cancelAtPeriodEnd }: PlanInStripe) => {
  if (!cancelAtPeriodEnd) return;
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message: ENDING_BLOCKS_PLAN_CHANGE_MESSAGE });
};

const changeOf = (plan: PlanInStripe, target: Target, prorationDate: number): PlanChange => {
  if (!plan.itemId) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'The subscription has no plan item to change.',
    });
  }
  const planned = plan.plannedChange && targetOf(plan.plannedChange);
  return { subscriptionId: plan.id, itemId: plan.itemId, ...target, prorationDate, planned };
};

const lock = (db: Db, { userId, tenantId, plan }: PlanOrder, change: PlanChange) =>
  open(db, { userId, tenantId, customerId: plan.customerId }, async () => requestOf(change));

/** Written down by work that charges nothing. A change that is paid counts from a real moment. */
const FREE = 0;

/**
 * Whoever is second hears of a payment, unless the open row says that there is none: it was written
 * by `underLock`. When that cannot be told, the word of a payment is the safe one.
 */
async function whenFree<T>(
  db: Db,
  { tenantId, plan }: PlanOrder,
  take: () => Promise<T>
): Promise<T> {
  return take().catch(async (error: unknown) => {
    const first = planChangeIn((await openRow(db, tenantId))?.request ?? '');
    const isFree = first?.prorationDate === FREE && sameTarget(first, plan);
    if (isFree) return refuse(PLAN_BEING_CHANGED_MESSAGE);
    throw error;
  });
}

/** The other card, or a refusal: nothing was charged, and the customer can type one. */
async function otherCardFor(plan: PlanInStripe, find: OtherCard): Promise<PlanChange['cards']> {
  const paying = await find(plan);
  if (paying) return { paying, ofPlan: plan.defaultPaymentMethodId ?? null };
  throw new TRPCError({ code: 'BAD_REQUEST', message: PLAN_CHANGE_CARD_REFUSED_MESSAGE });
}

/** Puts the other card on the plan for this change, and makes sure that it is the one to charge. */
async function useOtherCard(
  stripe: PlanChangeStripe,
  { cards, subscriptionId }: PlanChange
): Promise<void> {
  if (!cards) return;
  await stripe.updateSubscription(subscriptionId, { defaultPaymentMethodId: cards.paying });
  const { defaultPaymentMethodId } = await readPlan(stripe, subscriptionId);
  if (defaultPaymentMethodId === cards.paying) return;
  throw new TRPCError({ code: 'BAD_REQUEST', message: PLAN_CHANGE_CARD_REFUSED_MESSAGE });
}

export interface OrderNow extends Order {
  prorationDate: number;
  /** The card to try when the plan's own is refused. */
  other: OtherCard;
  /** The customer chose to pay with the other card alone: `own` default, or the one they typed. */
  otherCard?: string;
}

/**
 * Changes the plan now. The difference is charged at once, and the new plan is on only when that
 * charge has gone through.
 */
export async function changePlanNow(
  db: Db,
  stripe: PlanChangeStripe,
  order: OrderNow
): Promise<ChangeOutcome> {
  refuseEnding(order.plan);
  const { other, otherCard } = order;
  let change = { ...changeOf(order.plan, order.target, order.prorationDate), otherCard };
  const backup = otherCard ? undefined : other;
  const wanted = change;
  const { earlier, held } = await whenFree(db, order, async () => {
    const ended = await clearTheWay(db, stripe, order, { wanted, backup });
    return ended ? { earlier: ended } : { held: await lock(db, order, wanted) };
  });
  if (earlier) return earlier;

  try {
    const plan = await planToChange(db, stripe, held, order.plan);
    await order.checkPrice(plan);
    await hold(db, held);
    // Written down before anything is touched, as it is now: whoever ends this change puts it back.
    const cards = otherCard ? await otherCardFor(plan, other) : undefined;
    change = { ...change, cards, planned: plan.plannedChange && targetOf(plan.plannedChange) };
    held.request = requestOf(change);
    if (!(await writeDown(db, held, { request: held.request }))) throw running();
    await removePlanned(stripe, plan);
    await useOtherCard(stripe, change);
  } catch (error) {
    // Stripe was not asked to charge anything yet, so the next try may start at once.
    const ended = await endRefused(db, stripe, held, change);
    if (!ended.plannedLost && !ended.cardStays) throw error;
    return refusal(ended, error instanceof Error ? error.message : '');
  }
  const ended = await mayHaveCharged(namesOf(held), async () => {
    await charge(db, stripe, held, change);
    return conclude(db, stripe, held, change, backup);
  });
  return ended.status === 'refused' ? refusal(ended, PLAN_CHANGE_CARD_REFUSED_MESSAGE) : ended;
}

/** Work that charges nothing, while nobody else can change the plan. */
async function underLock(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder,
  work: (plan: PlanInStripe, held: Held) => Promise<PlanInStripe>
): Promise<PlanInStripe> {
  const { plan } = order;
  const held = await whenFree(db, order, async () => {
    await clearTheWay(db, stripe, order);
    return lock(db, order, changeOf(plan, targetOf(plan), FREE));
  });
  try {
    const done = await work(await planToChange(db, stripe, held, plan), held);
    await settle(db, held, plan.id);
    return done;
  } catch (error) {
    await fail(db, held);
    throw error;
  }
}

/** Plans a change for the end of the paid period. Nothing is charged, and the plan stays until then. */
export async function changePlanLater(
  db: Db,
  stripe: PlanChangeStripe,
  order: Order
): Promise<ChangeOutcome> {
  refuseEnding(order.plan);
  const { target } = order;
  const plan = await underLock(db, stripe, order, async (now, held) => {
    await order.checkPrice(now);
    const ask = () => stripe.schedulePlanChange(now, target, held.id);
    let written = await ask();
    // No answer is not a refusal. With the same key, asking again makes no second schedule.
    if (written.isFailure && !REFUSALS.has(failureOf(written).code ?? '')) written = await ask();
    const after = await readPlan(stripe, now.id);
    if (after.plannedChange && sameTarget(after.plannedChange, target)) return after;
    const { code = '', message } = failureOf(written);
    // Stripe takes one schedule for a plan: another one was made since this plan was read.
    const isNew = after.scheduleId !== now.scheduleId;
    if (isNew && (after.plannedChange || REFUSALS.has(code))) refuse(PLAN_ALREADY_PLANNED_MESSAGE);
    throw new TRPCError({ code: 'BAD_REQUEST', message });
  });
  return { status: 'planned', plan };
}

/** The customer keeps the plan they have: what was planned for the end of the period is removed. */
export function keepPlan(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder
): Promise<PlanInStripe> {
  return underLock(db, stripe, order, (plan) => removePlanned(stripe, plan));
}

/**
 * Cancels a plan that has something planned or waiting, which Stripe refuses to cancel at the end of
 * the period. Should the cancellation fail, the planned change is put back.
 */
export function cancelChangingPlan(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder,
  cancel: (plan: PlanInStripe) => Promise<PlanInStripe>
): Promise<PlanInStripe> {
  return underLock(db, stripe, order, async (plan, held) => {
    const change = changeOf(plan, targetOf(plan), FREE);
    try {
      return await cancel(await removePlanned(stripe, plan));
    } catch (error) {
      if (await restorePlanned(stripe, change, held.id)) throw error;
      const message = error instanceof Error ? error.message : '';
      return refusal({ status: 'refused', plannedLost: true }, message);
    }
  });
}

// ─── After the bank, and from the webhook ────────────────────────────────────

/** The webhook may be finishing the same change at this moment. */
const WEBHOOK_WAITS_MS = [500, 1_500, 3_000, 5_000];

/** Finishes a change once the customer's bank has answered. */
export async function finishPlanChange(
  db: Db,
  stripe: PlanChangeStripe,
  { tenantId, changeId, gaveUp }: { tenantId: string; changeId: string; gaveUp: boolean }
): Promise<ChangeOutcome> {
  for (const wait of [...WEBHOOK_WAITS_MS, 0]) {
    const row = await db.billingCheckoutAttempt.findFirst({ where: { id: changeId, tenantId } });
    const change = row && planChangeIn(row.request);
    if (!row || !change) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such change.' });
    if (row.state === 'SETTLED') {
      return { status: 'changed', plan: await readPlan(stripe, change.subscriptionId) };
    }
    if (row.state === 'FAILED') {
      return refusal({ status: 'refused', plannedLost: false }, PLAN_CHANGE_NOT_APPROVED_MESSAGE);
    }
    if (row.workedOnUntil <= new Date()) {
      const work = () => resume(db, stripe, row, change, { gaveUp });
      const ended = await mayHaveCharged(namesOf(heldFrom(row)), work);
      return ended.status === 'refused' ? refusal(ended, PLAN_CHANGE_NOT_APPROVED_MESSAGE) : ended;
    }
    if (wait) await pause(wait);
  }
  throw running();
}

/**
 * The webhook brought news of a subscription: an open change of it is ended when it was paid, or when
 * Stripe has given it up. A customer who closed the page at the bank is not needed for it.
 */
export async function followPlanChange(
  db: Db,
  stripe: PlanChangeStripe,
  tenantId: string
): Promise<void> {
  const row = await openRow(db, tenantId);
  const change = row && planChangeIn(row.request);
  if (!row || !change || !row.askedAt || row.workedOnUntil > new Date()) return;
  const stand = standOf(await readPlan(stripe, change.subscriptionId), change);
  const over = stand === 'gone' && !isWithin(IN_FLIGHT_MS, row.askedAt);
  if (stand !== 'changed' && !over) return;
  await resume(db, stripe, row, change, {}).catch((error: unknown) => {
    // Someone else has just taken it over, and ends it.
    if (!(error instanceof TRPCError && error.code === 'CONFLICT')) throw error;
  });
}
