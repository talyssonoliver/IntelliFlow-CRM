/**
 * Changing the plan a workspace has (#1697).
 *
 * A change that costs money happens now, and only when it is paid. Stripe keeps the old plan until
 * then (a pending update), so the invoice of the change is the one thing to follow: paid, the new
 * plan is on; void, nothing happened. The plan's own card is charged first. The administrator's own
 * card is tried only after a definite refusal, on the same invoice, so that two cards can never both
 * pay. After a refusal the customer may choose to pay with another card alone: see plan-change-cards.
 *
 * A payment that waits for the customer's bank stays open until Stripe says yes or no, until Stripe
 * gives it up, or until an administrator ends it. No other change ends it on its own.
 *
 * A change that costs less is planned for the end of the paid period.
 *
 * Every change is written down before Stripe is asked, as a checkout is: its id is the idempotency
 * key, and the open row is the workspace's lock. Two clicks, or two tabs, make one change.
 *
 * What Stripe says of the subscription decides, never the answer to one request: it is read again
 * before and after anything that takes a change back.
 */

import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import {
  CHECKOUT_RUNNING_MESSAGE,
  ENDING_BLOCKS_PLAN_CHANGE_MESSAGE,
  PLANNED_CHANGE_LOST_MESSAGE,
  PLANNED_CHANGE_STAYS_MESSAGE,
  PLAN_ALREADY_PLANNED_MESSAGE,
  OTHER_CARD_TOO_EARLY_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
  PLAN_CARD_NOT_BACK_MESSAGE,
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PLAN_CHANGE_AT_BANK_MESSAGE,
  PLAN_CHANGE_CANCELLED_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  RESUME_CARD_REFUSED_MESSAGE,
  RESUME_NOT_APPROVED_MESSAGE,
  PLAN_CHANGE_ENDED_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
  PLAN_CHANGE_NOT_CLOSED_MESSAGE,
} from '@intelliflow/validators';
import { refuseBeforePlanned, refuseOtherCard } from './before-renewal';
import {
  HELD_AFTER_FAILURE_MS,
  IN_FLIGHT_MS,
  REFUSALS,
  SETTLING,
  alarm,
  askUntilClear,
  change as writeDown,
  failureOf,
  heldFrom,
  hold,
  isWithin,
  keepToAsk,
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
import {
  cardsFor,
  hasEnded,
  saveTypedCard,
  takeCardsBack,
  useOtherCard,
  type CardsLeft,
  type KeepHold,
  type OwnCard,
} from './plan-change-cards';
import { endedByMessage, endedByOther, nameOf } from './plan-change-people';
import {
  isPauseDone,
  planChangeIn,
  requestOf,
  type PauseWork,
  type PlanChange,
  type ResumeWork,
  type Target,
} from './plan-change-request';
import { dateOf, secondsOf, type PauseMarks } from './pause-dates';
import { refusePaused } from './pause-refusals';
import { keepPauseOff, putPauseBack, turnPauseOff } from './pause-switch';

export interface PlanInStripe extends FoundSubscription {
  customerId: string;
  quantity: number;
  itemId?: string;
  cancelAtPeriodEnd: boolean;
  hasPendingUpdate?: boolean;
  scheduleId?: string;
  plannedChange?: Target & { at: Date };
  billingCycle?: 'monthly' | 'annual';
  /** The day Stripe counts the plan's months from. */
  billingCycleAnchor?: Date;
  /** Stripe skips the plan's bills. */
  pauseCollection?: { resumesAt?: Date };
}

export interface PlanChangeStripe extends Pick<
  CheckoutStripe,
  'voidInvoice' | 'attachPaymentMethod'
> {
  /** Null: there is no such card. Without a customer, nobody has it saved. */
  getPaymentMethod(paymentMethodId: string): Promise<Answer<{ customerId?: string } | null>>;
  detachPaymentMethod(paymentMethodId: string): Promise<Answer<unknown>>;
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
  /** Skips the bills that are made until then, and names the pause on the plan. */
  pauseSubscription(
    subscriptionId: string,
    resumesAt: Date,
    options: { metadata: PauseMarks; idempotencyKey?: string }
  ): Promise<Answer<unknown>>;
  /** Takes a pause off, with its names when they are given empty. It can end the plan as well. */
  endPause(
    subscriptionId: string,
    options: { metadata?: PauseMarks; cancelAtPeriodEnd?: true; idempotencyKey?: string }
  ): Promise<Answer<unknown>>;
  /** What a full new month costs today. Stripe says it only while the plan is not paused. */
  previewNewPeriod(
    subscriptionId: string
  ): Promise<Answer<{ amountDue: number; total: number; currency: string }>>;
  /** Charges it. The plan has the new month, and these names, only once that is paid. */
  startNewPeriod(
    subscriptionId: string,
    metadata: Record<string, string>,
    idempotencyKey: string
  ): Promise<Answer<PlanInStripe>>;
}

export type ChangeOutcome =
  /** `cardStays`: the other card that paid may still be on the plan. */
  | { status: 'changed'; plan: PlanInStripe; cardStays?: boolean }
  | { status: 'planned'; plan: PlanInStripe }
  /** The customer's bank has to approve the payment: the browser asks for it with this secret. */
  | { status: 'needs_approval'; changeId: string; clientSecret: string }
  /** The customer took it back while it waited for their bank: nothing was charged. */
  | { status: 'cancelled'; plan: PlanInStripe };

/** How a change ended or where it waits. `refused` becomes an error that says why. */
interface Refused extends Partial<CardsLeft> {
  status: 'refused';
  /** The pause that was to end is not on again yet. */
  pauseLeft?: boolean;
  plannedLost: boolean;
  /**
   * Stripe has no payment from a card it asked: refused, or the bank's window was closed. Otherwise the
   * change was taken back, or ran out of time.
   */
  byBank?: boolean;
}
type Ended =
  | (Extract<ChangeOutcome, { status: 'changed' }> & Partial<CardsLeft>)
  | Extract<ChangeOutcome, { status: 'needs_approval' }>
  | Refused;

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

const sameTarget = (a: Target, b: Target) => a.priceId === b.priceId && a.quantity === b.quantity;
export const targetOf = ({ priceId, quantity }: Target): Target => ({ priceId, quantity });
const samePlanned = (a?: Target, b?: Target) => (a && b ? sameTarget(a, b) : a === b);
/** Both end the same pause, for the same amount. */
const sameResume = ({ pause: a }: PlanChange, { pause: b }: PlanChange) =>
  a?.kind === 'resume' &&
  b?.kind === 'resume' &&
  a.of === b.of &&
  a.amount === b.amount &&
  a.currency === b.currency;
/** What a customer wants with both is the same, whatever they were shown as its price. */
const sameAim = (a: PlanChange, b: PlanChange) =>
  a.pause || b.pause ? sameResume(a, b) : sameTarget(a, b);
/** The same change at the same amount. What was planned before says nothing about that. */
const sameChange = (a: PlanChange, b: PlanChange) =>
  sameAim(a, b) &&
  a.subscriptionId === b.subscriptionId &&
  (!!a.pause || a.prorationDate === b.prorationDate) &&
  a.otherCard === b.otherCard;

// ─── What Stripe says of a change ────────────────────────────────────────────

const isRenewed = ({ currentPeriodEnd }: PlanInStripe, { renewsAt }: ResumeWork) =>
  secondsOf(currentPeriodEnd) > renewsAt;
/** The newest bill is the one of the new month, and not a renewal's. */
const hasOwnBill = (plan: PlanInStripe, work: ResumeWork) =>
  !!plan.latestInvoice && plan.latestInvoice.id !== work.billBefore && !isRenewed(plan, work);

/** `gone`: the subscription has the old plan, and nothing waits to change it. */
type Stand = 'changed' | 'approval' | 'settling' | 'refused' | 'gone';

export function standOf(plan: PlanInStripe, change: Target & Pick<PlanChange, 'pause'>): Stand {
  const { pause: work } = change;
  if (work ? isPauseDone(plan, work) : sameTarget(plan, change)) return 'changed';
  if (work && work.kind !== 'resume') return 'gone';
  const { status: invoice, paymentStatus: payment = '' } = plan.latestInvoice ?? {};
  // Its bill is paid, and the plan does not say so yet.
  if (work && invoice === 'paid' && hasOwnBill(plan, work)) return 'settling';
  if (!plan.hasPendingUpdate || invoice === 'void') return 'gone';
  if (invoice === 'paid' || SETTLING.has(payment)) return 'settling';
  if (payment === 'requires_action') return 'approval';
  return payment === 'requires_payment_method' ? 'refused' : 'settling';
}

/** A paid change reaches the subscription a moment after its payment. */
const SETTLE_WAITS_MS = [0, 500, 1_000, 2_000, 3_000];

export async function readPlan(stripe: PlanChangeStripe, id: string): Promise<PlanInStripe> {
  const plan = valueOf(await stripe.getSubscription(id));
  if (!plan) throw new TRPCError({ code: 'NOT_FOUND', message: 'No active subscription found.' });
  return plan;
}

interface Read {
  plan: PlanInStripe;
  stand: Stand;
}

async function readSettled(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<Read> {
  let read: Read | undefined;
  for (const wait of SETTLE_WAITS_MS) {
    if (wait) await pause(wait);
    await hold(db, held);
    const plan = await readPlan(stripe, change.subscriptionId);
    read = { plan, stand: standOf(plan, change) };
    if (read.stand !== 'settling') break;
  }
  return read!;
}

// ─── Ending a change ─────────────────────────────────────────────────────────

/**
 * Puts a change planned for the end of the period back, with the card the plan had before: the plan
 * may still name the other one. Says whether it is there.
 */
export async function restorePlanned(
  stripe: PlanChangeStripe,
  { planned, cards, subscriptionId }: PlanChange,
  { attemptId, keepHold }: { attemptId: string; keepHold: KeepHold }
): Promise<boolean> {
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
    const stillPays = cards && now.defaultPaymentMethodId === cards.paying;
    const card = stillPays ? cards.ofPlan : now.defaultPaymentMethodId;
    // Without one named here, Stripe would copy the other card from the plan.
    if (stillPays && !card) throw new Error('The plan does not have its own card back');
    const plan = { ...now, defaultPaymentMethodId: card ?? undefined };
    await keepHold();
    await stripe.schedulePlanChange(plan, planned, `${attemptId}-back`);
    if ((await read()).back) return true;
    throw new Error('Stripe did not take the planned change back');
  } catch (error) {
    alarm('A planned plan change was removed and could not be put back', { subscriptionId }, error);
    return false;
  }
}

/**
 * The plan as it was before the change: its pause, its cards, and what was planned unless the change
 * is on.
 */
export async function putBack(
  stripe: PlanChangeStripe,
  change: PlanChange,
  work: { attemptId: string; keepHold: KeepHold; wasMade?: boolean }
): Promise<CardsLeft & { plannedLost: boolean; pauseLeft: boolean }> {
  const setPause = work.wasMade ? keepPauseOff : putPauseBack;
  const pauseLeft = !(await setPause(stripe, change, work.keepHold));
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
  const { plannedLost, ...left } = await putBack(stripe, change, { attemptId: held.id, keepHold });
  const byBank = change.refused;
  if (left.cardStays || left.typedStays || left.pauseLeft) {
    const planned = plannedLost ? change.planned : undefined;
    const request = requestOf({ ...change, planned, over: true });
    await writeDown(db, held, { request, workedOnUntil: new Date(), stripeFailedAt: null });
    return { status: 'refused', plannedLost, byBank, ...left };
  }
  await writeDown(db, held, {
    state: 'FAILED',
    settledAt: new Date(),
    workedOnUntil: new Date(),
    request: requestOf(change),
  });
  return { status: 'refused', plannedLost, byBank };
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
  const request = requestOf({ ...change, endedMeanwhile: undefined });
  await writeDown(db, held, { request }).catch(() => false);
}

async function endChanged(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange,
  plan: PlanInStripe
): Promise<Ended> {
  if (change.endedMeanwhile) await tellPaidAfterEnd(db, held, change, plan);
  // The customer has paid and has the plan: whatever goes wrong from here on is not theirs to hear.
  const left = await takeCardsBack(stripe, change, () => hold(db, held)).catch(
    (): CardsLeft => ({ cardStays: true, typedStays: !!change.cards?.typed })
  );
  const isPauseOff = await keepPauseOff(stripe, change, () => hold(db, held));
  const isDone = !left.cardStays && !left.typedStays && isPauseOff;
  // Otherwise it stays open. The webhook, or the next change, finds the new plan and ends it.
  await (isDone ? settle(db, held, plan.id) : leaveOpen(db, held)).catch((error: unknown) => {
    console.error('[Billing] A plan change could not be settled', { id: held.id, error });
  });
  if (!change.cards) return { status: 'changed', plan };
  // The customer has the plan, whether or not it can be read once more.
  const now = await readPlan(stripe, plan.id).catch(() => plan);
  return { status: 'changed', plan: now, ...left };
}

const PAUSE_LEFT_MESSAGE = 'We are still putting your pause back, before your next bill.';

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
  if (stand === 'gone') return endRefused(db, stripe, held, { ...change, refused });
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
  change: PlanChange,
  backup?: OwnCard
): Promise<Ended> {
  let { plan, stand } = await readSettled(db, stripe, held, change);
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
  backup?: OwnCard;
  /** Who asks. Only the person who started a payment goes on with it: the bank asks in their browser. */
  userId?: string;
  /** That person ends the payment, whoever started it. */
  gaveUp?: boolean;
}

interface Unseen {
  row: OpenAttempt;
  plan: PlanInStripe;
  backup?: OwnCard;
  isWanted: boolean;
}

/** Stripe shows no trace of a change that it was asked for. */
async function resumeUnseen(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange,
  { row, plan, backup, isWanted }: Unseen
): Promise<Ended> {
  if (change.pause?.kind === 'resume') {
    const month = { ...change, pause: change.pause };
    return resumeUnseenMonth(db, stripe, held, month, { row, plan, backup, isWanted });
  }
  // The request may still be on its way, or be finished later.
  if (isWithin(IN_FLIGHT_MS, row.askedAt)) {
    if (!isWanted) return endUnclear(db, held);
    await charge(db, stripe, held, change);
    return conclude(db, stripe, held, change, backup);
  }
  if (isWithin(HELD_AFTER_FAILURE_MS, row.stripeFailedAt)) return endUnclear(db, held);
  return endRefused(db, stripe, held, change);
}

/**
 * How long the request for a new month is sent again after it was first made. Stripe forgets a key
 * after a day, and would then charge a second time. The payment also has to be over a day before the
 * next bill, which is why it may not begin later than `BEFORE_RENEWAL_MS` before that.
 */
export const RESEND_FOR_MS = 20 * 60 * 60_000;

/** The plan has no new month from this work, and nothing waits to become one. */
async function resumeUnseenMonth(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange & { pause: ResumeWork },
  { row, plan, backup, isWanted }: Unseen
): Promise<Ended> {
  const { pause: work, subscriptionId } = change;
  const { id: bill, status = '' } = plan.latestInvoice ?? {};
  const renewed = isRenewed(plan, work);
  if (renewed && !['draft', 'void'].includes(status)) {
    const { tenantId } = held;
    const names = { tenantId, subscriptionId, invoiceId: bill };
    alarm('A paused plan was charged on its old day, while its pause was being ended', names);
  }
  // Its bill was made and is void, or the next one was made: nothing can come of it any more.
  if (renewed || bill !== work.billBefore) return endRefused(db, stripe, held, change);
  const isYoung = isWithin(RESEND_FOR_MS, dateOf(change.prorationDate));
  if (isWanted && isYoung) {
    await turnPauseOff(stripe, subscriptionId, () => hold(db, held));
    await charge(db, stripe, held, change);
    return conclude(db, stripe, held, change, backup);
  }
  const mayCome = isWithin(IN_FLIGHT_MS, row.askedAt) || (isYoung && !!row.stripeFailedAt);
  return mayCome ? endUnclear(db, held) : endRefused(db, stripe, held, change);
}

/**
 * Goes on with work on a pause that nobody saw the end of. It charges nothing, so what Stripe shows
 * is the whole answer once no request can be on its way any more, and it is never sent again.
 */
async function resumePause(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<Ended> {
  const plan = await readPlan(stripe, change.subscriptionId);
  if (standOf(plan, change) === 'changed') return endChanged(db, stripe, held, change, plan);
  if (isWithin(IN_FLIGHT_MS, held.askedAt)) return refuse(PLAN_BEING_CHANGED_MESSAGE);
  return endRefused(db, stripe, held, change);
}

/** Setting a pause, or taking one off before it begins. */
const isFreePauseWork = ({ pause: work }: PlanChange) => !!work && work.kind !== 'resume';

/** Who ends a payment that waits at the bank, when that is not the person who started it. */
const endedByColleague = (stand: Stand, row: OpenAttempt, userId?: string) =>
  stand === 'approval' && userId !== row.userId ? userId : undefined;

/** Goes on with an open change from what Stripe says of it. Nobody else works on it meanwhile. */
async function resume(
  db: Db,
  stripe: PlanChangeStripe,
  row: OpenAttempt,
  change: PlanChange,
  { wanted, backup, userId, gaveUp }: Resumed
): Promise<Ended> {
  if (row.workedOnUntil > new Date()) throw running();
  const held = heldFrom(row);
  await hold(db, held);
  // Stripe was never asked: nothing can have been charged.
  if (!row.askedAt) return endRefused(db, stripe, held, change);
  try {
    if (isFreePauseWork(change)) return await resumePause(db, stripe, held, change);
    const { plan, stand } = await readSettled(db, stripe, held, change);
    const isWanted = !!wanted && sameChange(wanted, change);
    if (stand === 'changed') return await endChanged(db, stripe, held, change, plan);
    if (change.over) return await endRefused(db, stripe, held, change);
    if (stand === 'settling') return await endUnclear(db, held);
    if (stand === 'approval' && !gaveUp) {
      // An open question is no refusal, so nothing else may take its place.
      if (userId !== row.userId || (wanted && !isWanted)) refuse(PLAN_CHANGE_AT_BANK_MESSAGE);
      return await waitForBank(db, held, plan);
    }
    if (stand !== 'gone') {
      const endedBy = endedByColleague(stand, row, userId);
      return await takeBack(db, stripe, held, { ...change, endedBy });
    }
    return await resumeUnseen(db, stripe, held, change, { row, plan, backup, isWanted });
  } catch (error) {
    await leaveOpen(db, held);
    throw error;
  }
}

export const openRow = async (db: Db, tenantId: string): Promise<OpenAttempt | null> =>
  db.billingCheckoutAttempt.findFirst({ where: { tenantId, state: 'ASKING' } });

/**
 * Before a new change: ends the one that is open. Returns its result when it is the very change the
 * customer asks for, as after a second click.
 */
export async function clearTheWay(
  db: Db,
  stripe: PlanChangeStripe,
  { tenantId, userId, plan }: PlanOrder,
  resumed: Pick<Resumed, 'wanted' | 'backup'> = {}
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
  // Without the same wish the person is nobody here: a waiting payment is not theirs to go on with.
  const work = () => resume(db, stripe, row, change, { ...resumed, userId: wanted && userId });
  const ended = await mayHaveCharged(namesOf(heldFrom(row)), work);
  // A second click on a change that is paid hears of that, whatever is still to be put right.
  const isAnswer = ended.status === 'changed' && !!wanted && sameAim(wanted, change);
  const isPauseLeft = ended.status === 'refused' && !!ended.pauseLeft;
  const isClosed = !isPauseLeft && !('cardStays' in ended && (ended.cardStays || ended.typedStays));
  if (!isClosed && !isAnswer) refuse(PLAN_CHANGE_NOT_CLOSED_MESSAGE);
  if (ended.status === 'refused') return undefined;
  // The page knew of it already, and asks for something else now.
  if (ended.status === 'changed' && standOf(plan, change) === 'changed') return undefined;
  if (ended.status === 'changed' && !isAnswer) refuse(PLAN_CHANGED_MEANWHILE_MESSAGE);
  return ended;
}

// ─── New changes ─────────────────────────────────────────────────────────────

/** The plan as it is now that nobody else can change it, refused when it is not the one shown. */
export async function planToChange(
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
  const isShown = sameTarget(now, shown) && samePlanned(now.plannedChange, shown.plannedChange);
  if (!isShown || now.status !== shown.status || !samePause(now, shown)) {
    refuse(PLAN_CHANGED_MEANWHILE_MESSAGE);
  }
  return now;
}

const samePause = (a: PlanInStripe, b: PlanInStripe) =>
  (a.metadata?.pauseId || '') === (b.metadata?.pauseId || '') &&
  (a.metadata?.resumeId || '') === (b.metadata?.resumeId || '') &&
  !a.pauseCollection === !b.pauseCollection;

/** Removes what was planned for the end of the period, and makes sure that it is gone. */
export async function removePlanned(
  stripe: PlanChangeStripe,
  plan: PlanInStripe
): Promise<PlanInStripe> {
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

/** A plan that is paused, or set to end, is not changed: that is taken back first. */
const refuseHalted = (plan: PlanInStripe) => {
  refusePaused(plan);
  if (!plan.cancelAtPeriodEnd) return;
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message: ENDING_BLOCKS_PLAN_CHANGE_MESSAGE });
};

export const changeOf = (plan: PlanInStripe, target: Target, prorationDate: number): PlanChange => {
  if (!plan.itemId) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'The subscription has no plan item to change.',
    });
  }
  const planned = plan.plannedChange && targetOf(plan.plannedChange);
  return { subscriptionId: plan.id, itemId: plan.itemId, ...target, prorationDate, planned };
};

/** The row of work that charges nothing. A plan without an item we can read can still be ended. */
const freeChangeOf = (plan: PlanInStripe, planned?: Target): PlanChange => ({
  subscriptionId: plan.id,
  itemId: plan.itemId ?? '',
  ...targetOf(plan),
  prorationDate: FREE,
  planned,
});

/** Written down by work that charges nothing. A change that is paid counts from a real moment. */
const FREE = 0;

export const lock = (
  db: Db,
  { userId, tenantId, plan }: PlanOrder,
  change: PlanChange,
  attemptId?: string
) =>
  open(
    db,
    { userId, tenantId, customerId: plan.customerId },
    async () => requestOf(change),
    attemptId
  );

/**
 * Whoever is second hears of a payment, unless the open row says that there is none: it was written
 * by `underLock`. When that cannot be told, the word of a payment is the safe one.
 */
export async function whenFree<T>(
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

/** Which card pays besides the plan's own. */
export interface CardChoice {
  /** The administrator's own card, tried when the plan's is refused. */
  own: OwnCard;
  /** The customer chose to pay with another card alone: their `own` default, or the one they typed. */
  otherCard?: string;
  /** The plan is paid by the person who changes it. */
  isPayer: boolean;
}

export interface OrderNow extends Order, CardChoice {
  prorationDate: number;
}

/** How long a page's offer of another card is good after the refusal. */
const REFUSED_FOR_MS = 60 * 60_000;

/** Both are for the same thing. The price of a month may have changed since the refusal. */
const isRetryOf = (a: PlanChange, b: PlanChange) =>
  a.subscriptionId === b.subscriptionId &&
  (a.pause?.kind === 'resume' && b.pause?.kind === 'resume'
    ? a.pause.of === b.pause.of
    : !a.pause && !b.pause && sameTarget(a, b));

/**
 * The plan's own card goes first. Another one may only after Stripe has said no to a card for this
 * very change, which was written down when it did.
 */
export async function refuseWithoutRefusal(
  db: Db,
  { tenantId }: PlanOrder,
  wanted: PlanChange
): Promise<void> {
  const last = await db.billingCheckoutAttempt.findFirst({
    where: { tenantId },
    orderBy: { createdAt: 'desc' },
  });
  if (last?.state === 'ASKING') throw running();
  const change = last?.state === 'FAILED' ? planChangeIn(last.request) : undefined;
  const wasRefused = change?.refused || change?.refusedBefore;
  if (
    change &&
    isRetryOf(change, wanted) &&
    wasRefused &&
    isWithin(REFUSED_FOR_MS, last?.settledAt ?? null)
  )
    return;
  throw new TRPCError({ code: 'BAD_REQUEST', message: OTHER_CARD_TOO_EARLY_MESSAGE });
}

/**
 * Puts the card that pays on the plan, and takes away what is planned for it. Whatever it touches is
 * written down before that.
 */
export async function putCardOn(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  { plan, change }: { plan: PlanInStripe; change: PlanChange }
): Promise<void> {
  const keepHold = () => hold(db, held);
  held.request = requestOf(change);
  if (!(await writeDown(db, held, { request: held.request }))) throw running();
  await keepHold();
  await saveTypedCard(stripe, plan.customerId, change);
  await keepHold();
  await removePlanned(stripe, plan);
  await keepHold();
  await useOtherCard(stripe, change);
}

/** Clears what stands in the way of the charge. */
async function prepare(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  { order, wanted }: { order: OrderNow; wanted: PlanChange },
  note: (change: PlanChange) => void
): Promise<void> {
  const keepHold = () => hold(db, held);
  const plan = await planToChange(db, stripe, held, order.plan);
  await keepHold();
  await order.checkPrice(plan);
  await keepHold();
  const { otherCard } = order;
  refuseBeforePlanned(plan);
  if (otherCard) refuseOtherCard(plan);
  const cards = otherCard ? await cardsFor(stripe, plan, { ...order, otherCard }) : undefined;
  const planned = plan.plannedChange && targetOf(plan.plannedChange);
  const change = { ...wanted, cards, planned };
  note(change);
  await putCardOn(db, stripe, held, { plan, change });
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
  refuseHalted(order.plan);
  const { own, otherCard } = order;
  let change: PlanChange = {
    ...changeOf(order.plan, order.target, order.prorationDate),
    ...(otherCard && { otherCard, refusedBefore: true }),
  };
  const backup = otherCard ? undefined : own;
  const wanted = change;
  const { earlier, held } = await whenFree(db, order, async () => {
    const ended = await clearTheWay(db, stripe, order, { wanted, backup });
    if (ended) return { earlier: ended };
    if (otherCard) await refuseWithoutRefusal(db, order, wanted);
    return { held: await lock(db, order, wanted) };
  });
  if (earlier) return earlier;

  try {
    await prepare(db, stripe, held, { order, wanted }, (noted) => (change = noted));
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

/** One step of work that charges nothing. It keeps the lock before every call to Stripe. */
export interface Free {
  plan: PlanInStripe;
  attemptId: string;
  keepHold: KeepHold;
  /**
   * Instead of `keepHold` when the answer may stay unknown: the row then stays open for the next
   * look, also when nobody can write to it afterwards.
   */
  noteAsked: KeepHold;
}

const NOT_CONFIRMED_MESSAGE = 'We could not confirm this yet. Check Billing in a few minutes.';

/** Nobody knows whether Stripe did what it was asked for. The row stays open and is looked at again. */
export class NotConfirmedError extends TRPCError {
  constructor(cause?: unknown) {
    super({ code: 'CONFLICT', message: NOT_CONFIRMED_MESSAGE, cause });
  }
}

type WithoutId<T> = T extends { id: string } ? Omit<T, 'id'> : never;

export interface FreeWork {
  work: (free: Free) => Promise<PlanInStripe>;
  /** Whether Stripe shows what the work was for. */
  isDone: (plan: PlanInStripe) => boolean;
  /** Whoever finds the row left open puts this back. */
  plannedBefore?: Target;
  /** What the work does to a pause: whoever finds the row left open looks for that at Stripe. */
  pause?: WithoutId<PauseWork>;
}

/**
 * Work that charges nothing, while nobody else can change the plan. A downgrade the customer has just
 * taken back is not named as `plannedBefore`, so it cannot come back with the row.
 *
 * The lock can be lost while Stripe takes its time. Then Stripe is asked once more: what is done is
 * never reported as refused.
 */
export async function underLock(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder,
  { work, isDone, plannedBefore, pause: pauseWork }: FreeWork
): Promise<PlanInStripe> {
  const { plan } = order;
  const id = randomUUID();
  const change = {
    ...freeChangeOf(plan, plannedBefore),
    ...(pauseWork && { pause: { ...pauseWork, id } }),
  };
  const held = await whenFree(db, order, async () => {
    await clearTheWay(db, stripe, order);
    return lock(db, order, change, id);
  });
  const keepHold = () => hold(db, held);
  const noteAsked = async () => {
    if (!(await keepToAsk(db, held))) refuse(PLAN_BEING_CHANGED_MESSAGE);
  };
  let done: PlanInStripe | undefined;
  let problem: unknown = new TRPCError({ code: 'CONFLICT', message: PLAN_BEING_CHANGED_MESSAGE });
  try {
    const now = await planToChange(db, stripe, held, plan);
    await keepHold();
    done = await work({ plan: now, attemptId: held.id, keepHold, noteAsked });
  } catch (error) {
    if (error instanceof NotConfirmedError) {
      await leaveOpen(db, held);
      throw error;
    }
    problem = error;
  }
  const settledAt = new Date();
  const request = requestOf({ ...change, planned: undefined });
  const isOurs = await writeDown(
    db,
    held,
    done
      ? { state: 'SETTLED', settledAt, stripeSubscriptionId: plan.id, request }
      : { state: 'FAILED', settledAt, workedOnUntil: settledAt }
  );
  if (isOurs && done) return done;
  const now = isOurs ? undefined : await readPlan(stripe, plan.id);
  if (now && isDone(now)) return now;
  throw problem;
}

/** Plans a change for the end of the paid period. Nothing is charged, and the plan stays until then. */
export async function changePlanLater(
  db: Db,
  stripe: PlanChangeStripe,
  order: Order
): Promise<ChangeOutcome> {
  refuseHalted(order.plan);
  const { target } = order;
  const isDone = ({ plannedChange }: PlanInStripe) => samePlanned(plannedChange, target);
  const work = async ({ plan: now, attemptId, keepHold }: Free) => {
    await order.checkPrice(now);
    const ask = async () => {
      await keepHold();
      return stripe.schedulePlanChange(now, target, attemptId);
    };
    let written = await ask();
    // No answer is not a refusal. With the same key, asking again makes no second schedule.
    if (written.isFailure && !REFUSALS.has(failureOf(written).code ?? '')) written = await ask();
    await keepHold();
    const after = await readPlan(stripe, now.id);
    if (isDone(after)) return after;
    const { code = '', message } = failureOf(written);
    // Stripe takes one schedule for a plan: another one was made since this plan was read.
    const isNew = after.scheduleId !== now.scheduleId;
    if (isNew && (after.plannedChange || REFUSALS.has(code))) refuse(PLAN_ALREADY_PLANNED_MESSAGE);
    throw new TRPCError({ code: 'BAD_REQUEST', message });
  };
  const plan = await underLock(db, stripe, order, { work, isDone });
  return { status: 'planned', plan };
}

/** The customer keeps the plan they have: what was planned for the end of the period is removed. */
export function keepPlan(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder
): Promise<PlanInStripe> {
  return underLock(db, stripe, order, {
    work: ({ plan }) => removePlanned(stripe, plan),
    isDone: ({ scheduleId }) => !scheduleId,
  });
}

// ─── After the bank, and from the webhook ────────────────────────────────────

/** The webhook may be finishing the same change at this moment. */
const WEBHOOK_WAITS_MS = [500, 1_500, 3_000, 5_000];

/** How a change ended that waited for the customer's bank, in words of its own. */
function endAtBank(
  { pause: work }: PlanChange,
  ended: Refused,
  { gaveUp, plan }: { gaveUp: boolean; plan: PlanInStripe }
): ChangeOutcome {
  if (ended.byBank) {
    return refusal(ended, work ? RESUME_NOT_APPROVED_MESSAGE : PLAN_CHANGE_NOT_APPROVED_MESSAGE);
  }
  if (!gaveUp) return refusal(ended, PLAN_CHANGE_ENDED_MESSAGE);
  if (ended.cardStays || ended.plannedLost || ended.pauseLeft) {
    return refusal(ended, PLAN_CHANGE_CANCELLED_MESSAGE);
  }
  return { status: 'cancelled', plan };
}

/** How a change ended that somebody else has closed already, or undefined while it is open. */
async function closedAlready(
  stripe: PlanChangeStripe,
  state: string,
  change: PlanChange,
  gaveUp: boolean
): Promise<ChangeOutcome | undefined> {
  if (state !== 'SETTLED' && state !== 'FAILED') return undefined;
  const plan = await readPlan(stripe, change.subscriptionId);
  if (state === 'SETTLED') return { status: 'changed', plan };
  const ended: Refused = { status: 'refused', plannedLost: false, byBank: change.refused };
  return endAtBank(change, ended, { gaveUp, plan });
}

/**
 * Goes on with a change that waits for the customer's bank: finishes it when Stripe has the bank's
 * answer, and otherwise gives the bank's question once more. A closed browser or a lost connection is
 * no answer. Only `gaveUp` ends the payment, and any administrator may say so.
 */
export async function finishPlanChange(
  db: Db,
  stripe: PlanChangeStripe,
  asked: { tenantId: string; userId: string; changeId: string; gaveUp: boolean }
): Promise<ChangeOutcome> {
  const { tenantId, userId, changeId, gaveUp } = asked;
  for (const wait of [...WEBHOOK_WAITS_MS, 0]) {
    const row = await db.billingCheckoutAttempt.findFirst({ where: { id: changeId, tenantId } });
    const change = row && planChangeIn(row.request);
    if (!row || !change) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such change.' });
    const other = row.state === 'FAILED' && endedByOther(change, userId);
    if (other) return refuse(endedByMessage(await nameOf(db, tenantId, other)));
    const closed = await closedAlready(stripe, row.state, change, gaveUp);
    if (closed) return closed;
    if (row.workedOnUntil <= new Date()) {
      const work = () => resume(db, stripe, row, change, { userId, gaveUp });
      const ended = await mayHaveCharged(namesOf(heldFrom(row)), work);
      if (ended.status !== 'refused') return ended;
      const plan = await readPlan(stripe, change.subscriptionId);
      return endAtBank(change, ended, { gaveUp, plan });
    }
    await pause(wait);
  }
  throw running();
}

/**
 * The payment that waits for a bank in this workspace, for a page that was opened after it began.
 * startedBy is null for the person who started it.
 */
export async function waitingChange(
  db: Db,
  stripe: PlanChangeStripe,
  { tenantId, userId }: { tenantId: string; userId: string }
): Promise<(Target & { changeId: string; startedBy: string | null; resumes: boolean }) | null> {
  const row = await openRow(db, tenantId);
  const change = row && planChangeIn(row.request);
  if (!row?.askedAt || !change || change.over) return null;
  const plan = valueOf(await stripe.getSubscription(change.subscriptionId));
  if (!plan || standOf(plan, change) !== 'approval') return null;
  const startedBy = row.userId === userId ? null : await nameOf(db, tenantId, row.userId);
  return { ...targetOf(change), changeId: row.id, startedBy, resumes: !!change.pause };
}

/** Ends the open change of a plan that is gone, before another plan is bought. */
export async function endChangeOfGonePlan(
  db: Db,
  stripe: PlanChangeStripe,
  tenantId: string
): Promise<void> {
  const row = await openRow(db, tenantId);
  const change = row && planChangeIn(row.request);
  if (row && change) await resume(db, stripe, row, change, { gaveUp: true });
}

/**
 * The webhook brought news of a subscription: an open change of it is ended when it was paid, or when
 * Stripe has given it up. A customer who closed the page at the bank is not needed for it. A change
 * that is over but for its cards is tried again with every event.
 */
export async function followPlanChange(
  db: Db,
  stripe: PlanChangeStripe,
  tenantId: string
): Promise<void> {
  const row = await openRow(db, tenantId);
  const change = row && planChangeIn(row.request);
  if (!row || !change || row.workedOnUntil > new Date()) return;
  if (row.askedAt && !change.over) {
    const stand = standOf(await readPlan(stripe, change.subscriptionId), change);
    const isGone = stand === 'gone' && !isWithin(IN_FLIGHT_MS, row.askedAt);
    if (stand !== 'changed' && !isGone) return;
  }
  await resume(db, stripe, row, change, {}).catch((error: unknown) => {
    // Someone else has just taken it over, and ends it.
    if (!(error instanceof TRPCError && error.code === 'CONFLICT')) throw error;
  });
}
