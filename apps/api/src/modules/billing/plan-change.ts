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
import { refuseBeforePlanned, refuseOtherCard } from './before-renewal';
import {
  HELD_AFTER_FAILURE_MS,
  IN_FLIGHT_MS,
  REFUSALS,
  alarm,
  change as writeDown,
  failureOf,
  heldFrom,
  hold,
  isWithin,
  keepToAsk,
  leaveOpen,
  mayHaveCharged,
  namesOf,
  open,
  pause,
  refuse,
  valueOf,
  type Db,
  type Held,
  type OpenAttempt,
} from './one-subscription';
import {
  cardsFor,
  saveTypedCard,
  useOtherCard,
  type KeepHold,
  type OwnCard,
} from './plan-change-cards';
import { endedByMessage, endedByOther, nameOf } from './plan-change-people';
import {
  planChangeIn,
  requestOf,
  type PauseWork,
  type PlanChange,
  type ResumeWork,
  type Target,
} from './plan-change-request';
import { dateOf } from './pause-dates';
import { refusePaused } from './pause-refusals';
import { turnPauseOff } from './pause-switch';
import {
  endRefused,
  endChanged,
  refusal,
  endUnclear,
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
  isRenewed,
  type Stand,
  standOf,
  readPlan,
  readSettled,
} from './plan-change-stand';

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
