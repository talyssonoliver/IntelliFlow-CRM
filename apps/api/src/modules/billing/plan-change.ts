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
  PLANNED_CHANGE_STAYS_MESSAGE,
  PLAN_ALREADY_PLANNED_MESSAGE,
  OTHER_CARD_TOO_EARLY_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PLAN_CHANGE_AT_BANK_MESSAGE,
  PLAN_CHANGE_CANCELLED_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  RESUME_NOT_APPROVED_MESSAGE,
  PLAN_CHANGE_ENDED_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
  PLAN_CHANGE_NOT_CLOSED_MESSAGE,
} from '@intelliflow/validators';
import { BEFORE_RENEWAL_MS, refuseBeforePlanned, refuseOtherCard } from './before-renewal';
import { CustomerBusyError, underCustomerLock } from './customer-lock';
import {
  HELD_AFTER_FAILURE_MS,
  IN_FLIGHT_MS,
  REFUSALS,
  change as writeDown,
  fail,
  failureOf,
  heldFrom,
  hold,
  isWithin,
  keepToAsk,
  leaveOpen,
  mayHaveCharged,
  namesOf,
  open,
  openRow,
  pause,
  refuse,
  refuseUnclear,
  valueOf,
  type Answer,
  type Db,
  type Held,
  type OpenAttempt,
} from './one-subscription';
import {
  cardsFor,
  isDayOld,
  saveTypedCard,
  tellOnce,
  useOtherCard,
  type KeepHold,
  type OwnCard,
  type RefuseTyped,
} from './plan-change-cards';
import { endedByMessage, endedByOther, nameOf } from './plan-change-people';
import {
  planChangeIn,
  requestOf,
  type FreeAim,
  type PauseWork,
  type PlanChange,
  type ResumeWork,
  type Target,
} from './plan-change-request';
import { dbTime, freeSince, readDbClock } from './db-clock';
import { defaultOf } from './default-card';
import { lookAgainSoon } from './look-again';
import { dateOf } from './pause-dates';
import { refusePaused } from './pause-refusals';
import { turnPauseOff } from './pause-switch';
import {
  endElsewhere,
  endRefused,
  endChanged,
  noteBill,
  refusal,
  endUnclear,
  PAUSE_NOT_CLOSED_MESSAGE,
  takeBack,
  running,
  charge,
  conclude,
  waitForBank,
} from './plan-change-payment';
import {
  type PlanInStripe,
  type PlanChangeStripe,
  type ChangeOutcome,
  type Refused,
  type Ended,
  type PlanOrder,
  type Order,
  sameTarget,
  targetOf,
  samePlanned,
  sameAim,
  sameChange,
  isFreeDone,
  isRenewed,
  type Stand,
  type SwitchOn,
  standOf,
  readPlan,
  readSettled,
} from './plan-change-stand';

// ─── A change someone left open ──────────────────────────────────────────────

export interface Resumed {
  /** What the customer asks for now, when it may be the same change. */
  wanted?: PlanChange;
  backup?: OwnCard;
  /** Who asks. Only the person who started a payment goes on with it: the bank asks in their browser. */
  userId?: string;
  /** That person ends the payment, whoever started it. */
  gaveUp?: boolean;
  /** An operator ends it, who has checked Stripe. */
  byHand?: boolean;
  switchOn: SwitchOn;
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
  const bill = await billOf(db, stripe, held, change, plan);
  if (bill === 'paid') return endPaidOther(db, stripe, held, change, row);
  // The request may still be on its way, or be finished later.
  if (!bill && isWithin(IN_FLIGHT_MS, row.askedAt)) {
    if (!isWanted) return endUnclear(db, held);
    await charge(db, stripe, held, change);
    return conclude(db, stripe, held, change, backup);
  }
  const mayCome = !bill && !held.byHand && isWithin(HELD_AFTER_FAILURE_MS, row.stripeFailedAt);
  if (mayCome) return endUnclear(db, held);
  const isAsBefore = !change.from || sameTarget(plan, change.from);
  return (isAsBefore ? endRefused : endElsewhere)(db, stripe, held, change);
}

/** Somebody could still pay these. */
const UNPAID = new Set(['open', 'uncollectible']);

/**
 * What became of the bill of a change that the plan does not show, or undefined when we have seen
 * none. One that is still open would let somebody pay for nothing, so it is made void.
 */
async function billOf(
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

/** Its bill is paid, and the plan is another one than was sold. A person looks at the money. */
async function endPaidOther(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange,
  { askedAt }: OpenAttempt
): Promise<Ended> {
  // The plan may show it a moment after the payment.
  if (isWithin(IN_FLIGHT_MS, askedAt)) return endUnclear(db, held);
  const { tenantId } = held;
  const { invoiceId } = change;
  const message = 'A plan change was paid, and the plan is not the one that was sold';
  tellOnce(change, message, { tenantId, invoiceId });
  return endChanged(db, stripe, held, change, await readPlan(stripe, change.subscriptionId));
}

/**
 * How long the request for a new month is sent again after it was first made. Stripe forgets a key
 * after a day, and would then charge a second time.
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
  // Its bill was made and is void, or the next one was made: nothing can come of it any more.
  const isPast = isRenewed(plan, work) || plan.latestInvoice?.id !== work.billBefore;
  if (isPast) return endRefused(db, stripe, held, change);
  const isYoung = isWithin(RESEND_FOR_MS, dateOf(change.prorationDate));
  // The bank may take nearly a day, and by the old day the pause has to be on again.
  const hasTime = dateOf(work.renewsAt).getTime() - Date.now() >= BEFORE_RENEWAL_MS;
  if (isWanted && isYoung && hasTime) {
    await turnPauseOff(stripe, subscriptionId, () => hold(db, held));
    await charge(db, stripe, held, change);
    return conclude(db, stripe, held, change, backup);
  }
  const isHeld = isYoung && !!row.stripeFailedAt && !held.byHand;
  const mayCome = isWithin(IN_FLIGHT_MS, row.askedAt) || isHeld;
  return mayCome ? endUnclear(db, held) : endRefused(db, stripe, held, change);
}

/**
 * Goes on with work that nobody saw the end of. It charges nothing, so what Stripe shows
 * is the whole answer once no request can be on its way any more, and it is never sent again.
 */
async function resumeFree(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<Ended> {
  const plan = await readPlan(stripe, change.subscriptionId);
  if (standOf(plan, change) === 'changed') return endChanged(db, stripe, held, change, plan);
  if (isWithin(IN_FLIGHT_MS, held.askedAt)) throw new CustomerBusyError();
  return endRefused(db, stripe, held, change);
}

/** Work that charges nothing. A pause is set and taken off so, and only its end is paid. */
export const isFreeWork = ({ pause: work, free }: PlanChange) =>
  !!free || (!!work && work.kind !== 'resume');

/** Who ends a payment that waits at the bank, when that is not the person who started it. */
const endedByColleague = (stand: Stand, row: OpenAttempt, userId?: string) =>
  stand === 'approval' && userId !== row.userId ? userId : undefined;

/** The plan and where the change stands, or undefined when no payment of it can be under way. */
async function standNow(stripe: PlanChangeStripe, row: OpenAttempt, change: PlanChange) {
  if (!row.askedAt || change.over || isFreeWork(change)) return undefined;
  const plan = await readPlan(stripe, change.subscriptionId);
  return { plan, stand: standOf(plan, change) };
}

/** The bank is still asked. An open question is no refusal, so nothing else may take its place. */
function goOnAtBank(
  db: Db,
  held: Held,
  change: PlanChange,
  { row, plan, wanted, userId }: Resumed & { row: OpenAttempt; plan: PlanInStripe }
): Promise<Ended> {
  const isOther = !!wanted && !sameChange(wanted, change);
  if (userId !== row.userId || isOther) refuse(PLAN_CHANGE_AT_BANK_MESSAGE);
  return waitForBank(db, held, plan);
}

/** Goes on with an open change from what Stripe says of it. Nobody else works on it meanwhile. */
export async function resume(
  db: Db,
  stripe: PlanChangeStripe,
  row: OpenAttempt,
  change: PlanChange,
  resumed: Resumed
): Promise<Ended> {
  if (row.workedOnUntil > dbTime()) throw running();
  const now = await standNow(stripe, row, change);
  const isPaid = now?.stand === 'changed';
  // Before the customer's lock is asked for: a paid plan waits for nobody.
  if (now && isPaid) await resumed.switchOn(row.tenantId, now.plan);
  const held = { ...heldFrom(row), byHand: resumed.byHand };
  await hold(db, held);
  try {
    // Neither of the two sends anything to Stripe that changes something.
    const isAsItWas = !change.cards && !change.pause && change.choice === undefined;
    if (now && isPaid && isAsItWas) {
      return await endChanged(db, stripe, held, change, now.plan);
    }
    if (now?.stand === 'approval' && !resumed.gaveUp) {
      return await goOnAtBank(db, held, change, { ...resumed, row, plan: now.plan });
    }
    const work = () => goOn(db, stripe, held, change, { ...resumed, row });
    return await underCustomerLock(db, held.customerId, work, held.id);
  } catch (error) {
    // The workspace is free at once. The row stays, so whatever is left is looked at again.
    await leaveOpen(db, held);
    lookAgainSoon();
    if (!(error instanceof CustomerBusyError) || !now) throw error;
    if (isPaid) return { status: 'changed', plan: now.plan, ...leftOf(change) };
    return now.stand === 'approval' ? refuse(error.message) : refuseUnclear(held);
  }
}

const leftOf = ({ cards }: PlanChange) =>
  cards ? { cardStays: true, typedStays: !!cards.typed } : {};

async function goOn(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  known: PlanChange,
  resumed: Resumed & { row: OpenAttempt }
): Promise<Ended> {
  const { row, wanted, backup, userId, gaveUp } = resumed;
  // Stripe was never asked: nothing can have been charged.
  if (!row.askedAt) return endRefused(db, stripe, held, known);
  if (isFreeWork(known)) return resumeFree(db, stripe, held, known);
  const { plan, stand } = await readSettled(db, stripe, held, known);
  const change = await noteBill(db, held, known, { plan, stand });
  const isWanted = !!wanted && sameChange(wanted, change);
  if (stand === 'changed') return endChanged(db, stripe, held, change, plan);
  if (change.over) return endRefused(db, stripe, held, change);
  if (stand === 'settling') {
    return isPastHope(change) ? endElsewhere(db, stripe, held, change) : endUnclear(db, held);
  }
  if (stand === 'approval' && !gaveUp) return goOnAtBank(db, held, change, { ...resumed, plan });
  if (stand !== 'gone') {
    const endedBy = endedByColleague(stand, row, userId);
    return takeBack(db, stripe, held, { ...change, endedBy });
  }
  return resumeUnseen(db, stripe, held, change, { row, plan, backup, isWanted });
}

/** Its payment has been on its way for longer than Stripe keeps a change. A pause ends otherwise. */
const isPastHope = (change: PlanChange): boolean => !change.pause && isDayOld(change);

/** Something of the open change is still to be put right, so no other one begins. */
function refuseLeft(ended: Ended): void {
  if (ended.status === 'needs_approval') return;
  if (ended.status === 'refused' && ended.pauseLeft) refuse(PAUSE_NOT_CLOSED_MESSAGE);
  if (ended.status === 'refused' && ended.isOpen) throw new CustomerBusyError();
  if (ended.cardStays || ended.typedStays) refuse(PLAN_CHANGE_NOT_CLOSED_MESSAGE);
}

/**
 * Before a new change: ends the one that is open. Returns its result when it is the very change the
 * customer asks for, as after a second click.
 */
export async function clearTheWay(
  db: Db,
  stripe: PlanChangeStripe,
  { tenantId, userId, plan, switchOn }: PlanOrder,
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
      data: { state: 'SETTLED', stripeSubscriptionId: plan.id, settledAt: dbTime() },
    });
    return undefined;
  }
  const { wanted } = resumed;
  // Without the same wish the person is nobody here: a waiting payment is not theirs to go on with.
  const work = () =>
    resume(db, stripe, row, change, { ...resumed, switchOn, userId: wanted && userId });
  const ended = await mayHaveCharged(namesOf(heldFrom(row)), work);
  // A second click on a change that is paid hears of that, whatever is still to be put right.
  const isAnswer = ended.status === 'changed' && !!wanted && sameAim(wanted, change);
  if (!isAnswer) refuseLeft(ended);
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

/** What was planned is there still. Without a clear no from Stripe it may be removed later. */
export class PlannedStaysError extends TRPCError {
  constructor(
    readonly mayGo: boolean,
    cause?: unknown
  ) {
    super({ code: 'CONFLICT', message: PLANNED_CHANGE_STAYS_MESSAGE, cause });
  }
}

/** The change as it is written down when this went wrong before anything was charged. */
export const afterError = <T extends PlanChange>(change: T, error: unknown): T =>
  error instanceof PlannedStaysError && error.mayGo
    ? { ...change, removalAsked: dbTime().getTime() }
    : change;

const isRefusal = (answer: Answer<unknown>): boolean =>
  answer.isFailure && REFUSALS.has(failureOf(answer).code ?? '');

/** Removes what was planned for the end of the period, and makes sure that it is gone. */
export async function removePlanned(
  stripe: PlanChangeStripe,
  plan: PlanInStripe
): Promise<PlanInStripe> {
  if (!plan.scheduleId) return plan;
  const released = await stripe.releaseSchedule(plan.scheduleId);
  const now = await readPlan(stripe, plan.id).catch((error: unknown) => {
    throw released.isFailure && !isRefusal(released) ? new PlannedStaysError(true, error) : error;
  });
  if (!now.scheduleId) return now;
  console.error('[Billing] A planned plan change could not be removed', {
    id: plan.id,
    error: failureOf(released),
  });
  throw new PlannedStaysError(!isRefusal(released));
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
  return { subscriptionId: plan.id, itemId: plan.itemId, ...target, prorationDate };
};

/** What is planned for the plan as it was read under the lock: only that is taken away and put back. */
export const plannedOf = ({ plannedChange }: PlanInStripe): Target | undefined =>
  plannedChange && targetOf(plannedChange);

/** The row of work that charges nothing. A plan without an item we can read can still be ended. */
const freeChangeOf = (plan: PlanInStripe): PlanChange => ({
  subscriptionId: plan.id,
  itemId: plan.itemId ?? '',
  ...targetOf(plan),
  prorationDate: FREE,
});

/** The change with the payer's last choice of a default card before it. */
export async function withChoice<T extends PlanChange>(
  stripe: PlanChangeStripe,
  { plan }: PlanOrder,
  change: T
): Promise<T> {
  const { choice } = await defaultOf(stripe, plan.customerId);
  return { ...change, choice };
}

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
 * Work for whoever pays for the plan, one at a time. When it is not our turn nothing was begun, so the
 * new row ends and the workspace is free at once.
 */
export async function inTurn<T>(db: Db, held: Held, work: () => Promise<T>): Promise<T> {
  try {
    return await underCustomerLock(db, held.customerId, work, held.id);
  } catch (error) {
    if (error instanceof CustomerBusyError) await fail(db, held);
    throw error;
  }
}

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
    if (error instanceof CustomerBusyError) throw error;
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
  refuseTyped: RefuseTyped;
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

/** Written down before Stripe is asked for anything of it. */
export async function writeRequest(db: Db, held: Held, change: PlanChange): Promise<void> {
  held.request = requestOf(change);
  if (!(await writeDown(db, held, { request: held.request }))) throw running();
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
  await writeRequest(db, held, change);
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
  refuseHalted(plan);
  await keepHold();
  const confirmedTotal = await order.checkPrice(plan);
  await keepHold();
  const { otherCard } = order;
  refuseBeforePlanned(plan);
  if (otherCard) refuseOtherCard(plan);
  const cards = otherCard ? await cardsFor(stripe, plan, { ...order, otherCard }) : undefined;
  const before = { from: targetOf(plan), billBefore: plan.latestInvoice?.id ?? '' };
  const change = { ...wanted, ...before, confirmedTotal, cards, planned: plannedOf(plan) };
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
  const wanted: PlanChange = {
    ...changeOf(order.plan, order.target, order.prorationDate),
    ...(otherCard && { otherCard, refusedBefore: true }),
  };
  const backup = otherCard ? undefined : own;
  const { earlier, held, noted } = await whenFree(db, order, async () => {
    const ended = await clearTheWay(db, stripe, order, { wanted, backup });
    if (ended) return { earlier: ended };
    if (otherCard) await refuseWithoutRefusal(db, order, wanted);
    const noted = await withChoice(stripe, order, wanted);
    return { noted, held: await lock(db, order, noted) };
  });
  if (earlier) return earlier;
  return inTurn(db, held, () => payForChange(db, stripe, held, { order, wanted: noted, backup }));
}

async function payForChange(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  { order, wanted, backup }: { order: OrderNow; wanted: PlanChange; backup?: OwnCard }
): Promise<ChangeOutcome> {
  let change = wanted;
  try {
    await prepare(db, stripe, held, { order, wanted }, (noted) => (change = noted));
  } catch (error) {
    // Stripe was not asked to charge anything yet, so the next try may start at once.
    const ended = await endRefused(db, stripe, held, afterError(change, error));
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

export const NOT_CONFIRMED_MESSAGE =
  'We could not confirm this yet. Check Billing in a few minutes.';

/** Nobody knows whether Stripe did what it was asked for. The row stays open and is looked at again. */
export class NotConfirmedError extends TRPCError {
  constructor(cause?: unknown) {
    super({ code: 'CONFLICT', message: NOT_CONFIRMED_MESSAGE, cause });
  }
}

/** The plan after a request that charges nothing. What Stripe shows counts, not its answer. */
export async function readAfter(
  stripe: PlanChangeStripe,
  planId: string,
  answer: Answer<unknown>,
  isDone: (plan: PlanInStripe) => boolean
): Promise<PlanInStripe> {
  const isRefused = isRefusal(answer);
  const after = await readPlan(stripe, planId).catch((error: unknown) => {
    throw isRefused ? error : new NotConfirmedError(error);
  });
  if (isDone(after)) return after;
  if (!isRefused) throw new NotConfirmedError();
  throw new TRPCError({ code: 'BAD_REQUEST', message: failureOf(answer).message });
}

/** `removePlanned` as a step of work that charges nothing. */
export async function removeFirst(
  stripe: PlanChangeStripe,
  { plan, noteAsked }: Free
): Promise<PlanInStripe> {
  if (!plan.scheduleId) return plan;
  await noteAsked();
  return removePlanned(stripe, plan).catch((error: unknown) => {
    throw error instanceof PlannedStaysError && error.mayGo ? new NotConfirmedError(error) : error;
  });
}

type WithoutId<T> = T extends { id: string } ? Omit<T, 'id'> : never;

export interface FreeWork {
  work: (free: Free) => Promise<PlanInStripe>;
  /** Whether Stripe shows what the work was for. */
  isDone: (plan: PlanInStripe) => boolean;
  /** The same for whoever finds the row left open, unless the work is on a pause. */
  aim?: FreeAim;
  /** It takes away what is planned for the plan: whoever finds the row left open puts that back. */
  endsPlanned?: boolean;
  /** What the work does to a pause: whoever finds the row left open looks for that at Stripe. */
  pause?: WithoutId<PauseWork>;
}

/**
 * Work that charges nothing, while nobody else can change the plan. A downgrade the customer has just
 * taken back is not written down, so it cannot come back with the row.
 *
 * The lock can be lost while Stripe takes its time. Then Stripe is asked once more: what is done is
 * never reported as refused.
 */
export async function underLock(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder,
  free: FreeWork
): Promise<PlanInStripe> {
  const { plan } = order;
  const { pause: pauseWork, aim } = free;
  const id = randomUUID();
  const change = {
    ...freeChangeOf(plan),
    ...(aim && { free: aim }),
    ...(pauseWork && { pause: { ...pauseWork, id } }),
  };
  const held = await whenFree(db, order, async () => {
    await clearTheWay(db, stripe, order);
    return lock(db, order, change, id);
  });
  return inTurn(db, held, () => workFree(db, stripe, held, { plan, change, ...free }));
}

async function workFree(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  { plan, change, work, isDone, endsPlanned }: FreeWork & { plan: PlanInStripe; change: PlanChange }
): Promise<PlanInStripe> {
  const keepHold = () => hold(db, held);
  const noteAsked = async () => {
    if (!(await keepToAsk(db, held))) refuse(PLAN_BEING_CHANGED_MESSAGE);
  };
  let done: PlanInStripe | undefined;
  let problem: unknown = new TRPCError({ code: 'CONFLICT', message: PLAN_BEING_CHANGED_MESSAGE });
  try {
    const now = await planToChange(db, stripe, held, plan);
    await keepHold();
    if (endsPlanned) {
      const noted = { request: requestOf({ ...change, planned: plannedOf(now) }) };
      if (!(await writeDown(db, held, noted))) refuse(PLAN_BEING_CHANGED_MESSAGE);
    }
    done = await work({ plan: now, attemptId: held.id, keepHold, noteAsked });
  } catch (error) {
    if (error instanceof NotConfirmedError) {
      await leaveOpen(db, held);
      throw error;
    }
    problem = error;
  }
  const settledAt = dbTime();
  const request = requestOf(change);
  const isOurs = await writeDown(
    db,
    held,
    done
      ? { state: 'SETTLED', settledAt, stripeSubscriptionId: plan.id, request }
      : { state: 'FAILED', settledAt, workedOnUntil: freeSince() }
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
  const aim = { kind: 'later', to: targetOf(target) } as const;
  const isDone = (plan: PlanInStripe) => isFreeDone(plan, aim);
  const work = async ({ plan: now, attemptId, noteAsked }: Free) => {
    refuseHalted(now);
    await order.checkPrice(now);
    const ask = async () => {
      await noteAsked();
      return stripe.schedulePlanChange(now, target, attemptId);
    };
    let written = await ask();
    // No answer is not a refusal. With the same key, asking again makes no second schedule.
    if (written.isFailure && !isRefusal(written)) written = await ask();
    return readAfter(stripe, now.id, written, (after) => {
      if (isDone(after)) return true;
      // Stripe takes one schedule for a plan: another one was made since this plan was read.
      const isNew = after.scheduleId !== now.scheduleId;
      if (isNew && (after.plannedChange || isRefusal(written))) {
        refuse(PLAN_ALREADY_PLANNED_MESSAGE);
      }
      return false;
    });
  };
  const plan = await underLock(db, stripe, order, { work, isDone, aim });
  return { status: 'planned', plan };
}

/** The customer keeps the plan they have: what was planned for the end of the period is removed. */
export function keepPlan(
  db: Db,
  stripe: PlanChangeStripe,
  order: PlanOrder
): Promise<PlanInStripe> {
  const aim = { kind: 'keep' } as const;
  return underLock(db, stripe, order, {
    work: (free) => removeFirst(stripe, free),
    isDone: (plan) => isFreeDone(plan, aim),
    aim,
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
  if (ended.elsewhere) return refusal(ended, PLAN_CHANGED_MEANWHILE_MESSAGE);
  if (ended.byBank) {
    return refusal(ended, work ? RESUME_NOT_APPROVED_MESSAGE : PLAN_CHANGE_NOT_APPROVED_MESSAGE);
  }
  if (!gaveUp) return refusal(ended, PLAN_CHANGE_ENDED_MESSAGE);
  if (ended.cardStays || ended.plannedLost || ended.pauseLeft) {
    return refusal(ended, PLAN_CHANGE_CANCELLED_MESSAGE);
  }
  return { status: 'cancelled', plan };
}

async function outcomeAtBank(
  stripe: PlanChangeStripe,
  change: PlanChange,
  ended: Ended,
  gaveUp: boolean
): Promise<ChangeOutcome> {
  if (ended.status !== 'refused') return ended;
  const plan = await readPlan(stripe, change.subscriptionId);
  return endAtBank(change, ended, { gaveUp, plan });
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
  const { refused: byBank, elsewhere } = change;
  const ended: Refused = { status: 'refused', plannedLost: false, byBank, elsewhere };
  return endAtBank(change, ended, { gaveUp, plan });
}

/** Someone else has taken the change over at that moment, so how it ends is in its row soon. */
function waitWhenTaken(error: unknown): undefined {
  if (error instanceof TRPCError && error.message === CHECKOUT_RUNNING_MESSAGE) return;
  throw error;
}

/**
 * Goes on with a change that waits for the customer's bank: finishes it when Stripe has the bank's
 * answer, and otherwise gives the bank's question once more. A closed browser or a lost connection is
 * no answer. Only `gaveUp` ends the payment, and any administrator may say so.
 */
export async function finishPlanChange(
  db: Db,
  stripe: PlanChangeStripe,
  asked: {
    tenantId: string;
    userId: string;
    changeId: string;
    gaveUp: boolean;
    switchOn: SwitchOn;
  }
): Promise<ChangeOutcome> {
  const { tenantId, userId, changeId, gaveUp, switchOn } = asked;
  for (const wait of [...WEBHOOK_WAITS_MS, 0]) {
    await readDbClock(db);
    const row = await db.billingCheckoutAttempt.findFirst({ where: { id: changeId, tenantId } });
    const change = row && planChangeIn(row.request);
    if (!row || !change) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such change.' });
    const other = row.state === 'FAILED' && endedByOther(change, userId);
    if (other) return refuse(endedByMessage(await nameOf(db, tenantId, other)));
    const closed = await closedAlready(stripe, row.state, change, gaveUp);
    if (closed) return closed;
    if (row.workedOnUntil <= dbTime()) {
      const work = () => resume(db, stripe, row, change, { userId, gaveUp, switchOn });
      const ended = await mayHaveCharged(namesOf(heldFrom(row)), work).catch(waitWhenTaken);
      if (ended) return outcomeAtBank(stripe, change, ended, gaveUp);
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
  tenantId: string,
  switchOn: SwitchOn
): Promise<void> {
  const row = await openRow(db, tenantId);
  const change = row && planChangeIn(row.request);
  if (row && change) await resume(db, stripe, row, change, { gaveUp: true, switchOn });
}

/**
 * The webhook brought news of a subscription: an open change of it is ended when it was paid, or when
 * Stripe has given it up. A customer who closed the page at the bank is not needed for it. A change
 * that is over but for its cards is tried again with every event.
 */
export async function followPlanChange(
  db: Db,
  stripe: PlanChangeStripe,
  tenantId: string,
  switchOn: SwitchOn
): Promise<void> {
  const row = await openRow(db, tenantId);
  const change = row && planChangeIn(row.request);
  if (!row || !change) return;
  // Whoever works on it may stop in the middle, and no other event may come.
  if (row.workedOnUntil > dbTime()) return lookAgainSoon();
  if (row.askedAt && !change.over) {
    const stand = standOf(await readPlan(stripe, change.subscriptionId), change);
    const isGone =
      (stand === 'gone' && !isWithin(IN_FLIGHT_MS, row.askedAt)) ||
      (stand === 'settling' && isPastHope(change));
    if (stand === 'gone' || stand === 'settling') lookAgainSoon();
    if (stand !== 'changed' && !isGone) return;
  }
  await resume(db, stripe, row, change, { switchOn }).catch((error: unknown) => {
    // Someone else has just taken it over, and ends it.
    if (!(error instanceof TRPCError && error.code === 'CONFLICT')) throw error;
  });
}
